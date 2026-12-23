/**
 * Phase 4.3 — a capture is applied only when the GATEWAY's own facts say it is the money we asked
 * for: status captured, INR, and exactly the amount the gateway order was minted for. Anything
 * else is refunded, never applied and never dropped.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { gatewayCaptureOrphans, payments } from '@/db/schema/index.js';
import { settleGatewayCapture } from '@/shared/payments/settle-gateway.js';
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

async function pendingUpiOrder() {
  const world = await createMoneyWorld(app);
  const { orderId } = await placeOrder(world, { awaitingPayment: true });
  const pay = (await db.query.payments.findFirst({ where: eq(payments.orderId, orderId) }))!;
  expect(pay.status).toBe('pending');
  expect(pay.gatewayOrderId, 'placement mints the gateway order').toBeTruthy();
  return { world, orderId, pay, gatewayOrderId: pay.gatewayOrderId! };
}

const orphansOf = (gatewayPaymentId: string) =>
  db.query.gatewayCaptureOrphans.findMany({
    where: eq(gatewayCaptureOrphans.gatewayPaymentId, gatewayPaymentId),
  });

describe('capture verification', () => {
  it('a captured payment for exactly the minted amount settles the order', async () => {
    const { orderId, gatewayOrderId } = await pendingUpiOrder();
    const payment = testGateway.capture({ gatewayOrderId });

    const r = await settleGatewayCapture(db, { gatewayOrderId, payment });

    expect(r.verdict).toBe('captured');
    expect(r.settledOrderIds).toEqual([orderId]);
    expect((await orderRow(orderId)).status).toBe('routing');
    expect(await orphansOf(payment.id)).toHaveLength(0);
  });

  it.each([
    ['an UNDER-payment', (a: number) => a - 100, 'INR'],
    ['an OVER-payment', (a: number) => a + 100, 'INR'],
    ['a foreign-currency capture of the right number', (a: number) => a, 'USD'],
  ])('%s is refunded, never applied: the order stays unpaid', async (_label, amountOf, currency) => {
    const { orderId, pay, gatewayOrderId } = await pendingUpiOrder();
    const payment = testGateway.capture({ gatewayOrderId, amountPaise: amountOf(pay.amountPaise), currency });

    const r = await settleGatewayCapture(db, { gatewayOrderId, payment });
    await drainJobs();

    expect(r.verdict).toBe('amount_mismatch');
    expect(r.settledOrderIds).toEqual([]);
    expect((await orderRow(orderId)).status).toBe('pending');
    expect((await db.query.payments.findFirst({ where: eq(payments.id, pay.id) }))!.status).toBe('pending');

    const orphans = await orphansOf(payment.id);
    expect(orphans).toHaveLength(1);
    expect(orphans[0]).toMatchObject({ reason: 'amount_mismatch', amountPaise: payment.amountPaise });
    // The whole captured amount goes back — through the gateway, once.
    expect(testGateway.refundRequests.map((q) => [q.sourceGatewayRef, q.amountPaise])).toEqual([
      [payment.id, payment.amountPaise],
    ]);
  });

  it('an authorized-but-not-captured payment is not money: nothing changes, nothing is refunded', async () => {
    const { orderId, pay, gatewayOrderId } = await pendingUpiOrder();
    const payment = testGateway.capture({ gatewayOrderId, status: 'authorized' });

    const r = await settleGatewayCapture(db, { gatewayOrderId, payment });

    expect(r.verdict).toBe('not_captured');
    expect((await orderRow(orderId)).status).toBe('pending');
    expect((await db.query.payments.findFirst({ where: eq(payments.id, pay.id) }))!.status).toBe('pending');
    expect(await orphansOf(payment.id)).toHaveLength(0);
    expect(testGateway.refundRequests).toHaveLength(0);
  });

  it('a payment that names a DIFFERENT gateway order cannot settle this one', async () => {
    const a = await pendingUpiOrder();
    const b = await pendingUpiOrder();
    // Paid against b's checkout, presented as a's.
    const payment = testGateway.capture({ gatewayOrderId: b.gatewayOrderId, amountPaise: a.pay.amountPaise });

    const r = await settleGatewayCapture(db, { gatewayOrderId: a.gatewayOrderId, payment });

    expect(r.verdict).toBe('amount_mismatch');
    expect((await orderRow(a.orderId)).status).toBe('pending');
  });

  it('a capture against a gateway order none of our rows carry is recorded and refunded, not dropped', async () => {
    const payment = testGateway.capture({ gatewayOrderId: 'order_nobody_owns_this', amountPaise: 12_345 });

    const r = await settleGatewayCapture(db, { gatewayOrderId: 'order_nobody_owns_this', payment });
    await drainJobs();

    expect(r.verdict).toBe('unknown_order');
    const orphans = await orphansOf(payment.id);
    expect(orphans).toHaveLength(1);
    expect(orphans[0]).toMatchObject({ reason: 'unknown_gateway_order', amountPaise: 12_345, orderId: null, paymentId: null });
    expect(testGateway.refundRequests.map((q) => q.amountPaise)).toEqual([12_345]);
  });

  it('replaying a settled capture is a no-op: no second flip, no orphan, no refund', async () => {
    const { orderId, gatewayOrderId } = await pendingUpiOrder();
    const payment = testGateway.capture({ gatewayOrderId });
    await settleGatewayCapture(db, { gatewayOrderId, payment });

    const again = await settleGatewayCapture(db, { gatewayOrderId, payment });

    expect(again.verdict).toBe('captured');
    expect(again.alreadySettled).toBe(true);
    expect(await orphansOf(payment.id)).toHaveLength(0);
    expect(testGateway.refundRequests).toHaveLength(0);
    expect((await orderRow(orderId)).status).toBe('routing');
  });
});
