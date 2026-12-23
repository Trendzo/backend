/**
 * PAY-F1: the abandonment sweep must ask the gateway before it cancels an unpaid order. A customer who
 * paid while the webhook was delayed or lost must keep their order — not have it cancelled and the money
 * refunded — and an unreachable gateway means "skip", never "cancel".
 */
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { gatewayCaptureOrphans, orders, payments } from '@/db/schema/index.js';
import { sweepStalePayments } from '@/shared/orders/lifecycle-sweeps.js';
import { createMoneyWorld, drainJobs, orderRow, placeOrder, retireOutboxBacklog } from './helpers/money-kit.js';
import { testGateway } from './support/test-gateway.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
beforeEach(retireOutboxBacklog);
afterAll(async () => {
  await app.close();
  await pool.end();
});

async function abandonedUpiOrder(status: 'pending' | 'payment_failed' = 'pending') {
  const world = await createMoneyWorld(app);
  const { orderId } = await placeOrder(world, { awaitingPayment: true });
  const pay = (await db.query.payments.findFirst({ where: eq(payments.orderId, orderId) }))!;
  await db
    .update(orders)
    .set({ status, placedAt: new Date(Date.now() - 48 * 3_600_000) })
    .where(eq(orders.id, orderId));
  if (status === 'payment_failed') await db.update(payments).set({ status: 'failed', settledAt: new Date() }).where(eq(payments.id, pay.id));
  return { orderId, pay, gatewayOrderId: pay.gatewayOrderId! };
}

describe.each(['pending', 'payment_failed'] as const)('an order stuck in %s', (status) => {
  it('is cancelled when the gateway positively reports no payment', async () => {
    const { orderId } = await abandonedUpiOrder(status);
    await sweepStalePayments(db);
    expect((await orderRow(orderId)).status).toBe('cancelled');
  });

  it('is KEPT, settled and routed when the gateway holds a capture whose webhook was lost', async () => {
    const { orderId, gatewayOrderId } = await abandonedUpiOrder(status);
    testGateway.capture({ gatewayOrderId });

    await sweepStalePayments(db);

    expect((await orderRow(orderId)).status).toBe('routing');
    const pay = await db.query.payments.findFirst({ where: eq(payments.orderId, orderId) });
    expect(pay!.status).toBe('succeeded');
    expect(testGateway.refundRequests).toHaveLength(0);
  });

  it('is left alone when the gateway cannot be asked — never cancelled on an error', async () => {
    const { orderId } = await abandonedUpiOrder(status);
    testGateway.script.fetchOrderPayments.push('error');

    await sweepStalePayments(db);
    expect((await orderRow(orderId)).status).toBe(status);

    // The next pass, with the gateway back, decides normally.
    await sweepStalePayments(db);
    expect((await orderRow(orderId)).status).toBe('cancelled');
  });

  it('cancels and refunds when the only capture is for the WRONG amount (it is an orphan, not payment)', async () => {
    const { orderId, pay, gatewayOrderId } = await abandonedUpiOrder(status);
    const payment = testGateway.capture({ gatewayOrderId, amountPaise: pay.amountPaise - 100 });

    await sweepStalePayments(db);
    await drainJobs();

    expect((await orderRow(orderId)).status).toBe('cancelled');
    const orphans = await db.query.gatewayCaptureOrphans.findMany({ where: eq(gatewayCaptureOrphans.gatewayPaymentId, payment.id) });
    expect(orphans).toHaveLength(1);
    expect(testGateway.refundRequests.map((q) => q.amountPaise)).toEqual([payment.amountPaise]);
  });
});

describe('a group checkout', () => {
  it('one lost webhook for a shared gateway order settles every child, and none is cancelled', async () => {
    const world = await createMoneyWorld(app);
    const a = await placeOrder(world, { awaitingPayment: true });
    const b = await placeOrder(world, { awaitingPayment: true });
    const payA = (await db.query.payments.findFirst({ where: eq(payments.orderId, a.orderId) }))!;
    const payB = (await db.query.payments.findFirst({ where: eq(payments.orderId, b.orderId) }))!;
    await db.update(payments).set({ gatewayOrderId: payA.gatewayOrderId }).where(eq(payments.id, payB.id));
    testGateway.orders.set(payA.gatewayOrderId!, {
      id: payA.gatewayOrderId!,
      amountPaise: payA.amountPaise + payB.amountPaise,
      currency: 'INR',
    });
    testGateway.capture({ gatewayOrderId: payA.gatewayOrderId! });
    await db
      .update(orders)
      .set({ placedAt: new Date(Date.now() - 48 * 3_600_000) })
      .where(inArray(orders.id, [a.orderId, b.orderId]));

    await sweepStalePayments(db);

    expect((await orderRow(a.orderId)).status).toBe('routing');
    expect((await orderRow(b.orderId)).status).toBe('routing');
  });
});
