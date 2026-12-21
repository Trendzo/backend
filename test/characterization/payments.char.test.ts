/**
 * CHARACTERIZATION TESTS: payments, refunds and the Razorpay webhook (audit PAY-F1, PAY-F4).
 * Pin today's behaviour, defects included; rewrite deliberately when a phase fixes one.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/shared/payments/settle-gateway.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/payments/settle-gateway.js')>();
  return { ...actual, settleGatewayCapture: vi.fn(actual.settleGatewayCapture) };
});

import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { orders, payments, refundDisbursements, refunds } from '@/db/schema/index.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { sweepStalePayments } from '@/shared/orders/lifecycle-sweeps.js';
import { settleGatewayCapture } from '@/shared/payments/settle-gateway.js';
import { forceFailDisbursement } from '@/shared/refunds/force-fail.js';
import { createMoneyWorld, orderRow, placeOrder, signedWebhook } from '../helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('webhook signature (PAY-F11: no unsigned path in any environment)', () => {
  const body = { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_x', order_id: 'order_x' } } } };
  const post = (headers: Record<string, string>, payload: string) =>
    app.inject({ method: 'POST', url: '/api/v1/webhooks/razorpay', headers, payload });

  it('rejects a missing, malformed or wrongly keyed signature', async () => {
    const ok = signedWebhook(body);
    expect((await post({ 'content-type': 'application/json' }, ok.payload)).statusCode).toBe(400);
    expect((await post({ ...ok.headers, 'x-razorpay-signature': 'nope' }, ok.payload)).statusCode).toBe(400);
    const wrongKey = signedWebhook(body, 'some-other-secret');
    expect((await post(wrongKey.headers, wrongKey.payload)).statusCode).toBe(400);
  });

  it('rejects a body that was altered after signing', async () => {
    const ok = signedWebhook(body);
    expect((await post(ok.headers, ok.payload.replace('pay_x', 'pay_y'))).statusCode).toBe(400);
  });
});

describe('PAY-F1: the webhook swallows handler failures', () => {
  it('a capture whose handler throws is still acknowledged 200 (Razorpay will not retry)', async () => {
    vi.mocked(settleGatewayCapture).mockRejectedValueOnce(new Error('database unavailable'));
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/razorpay',
      ...signedWebhook({
        event: 'payment.captured',
        payload: { payment: { entity: { id: 'pay_x', order_id: 'order_x', amount: 100, currency: 'INR', status: 'captured' } } },
      }),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true });
  });
});

describe('PAY-F1: abandonment sweep decides from OUR database only', () => {
  it('a pending UPI order past the abandon window is cancelled with no gateway lookup', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, { awaitingPayment: true });
    expect((await orderRow(orderId)).status).toBe('pending');
    await db
      .update(orders)
      .set({ placedAt: new Date(Date.now() - 2 * 3_600_000) })
      .where(eq(orders.id, orderId));

    const counts = await sweepStalePayments(db);

    expect(counts.pendingCancelled).toBeGreaterThanOrEqual(1);
    expect((await orderRow(orderId)).status).toBe('cancelled');
  });
});

describe('PAY-F4: force-fail has no guard against a gateway refund that already landed', () => {
  it('accepts a SUCCEEDED gateway leg: fails it and queues a second pending leg for the same money', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    const pay = await db.query.payments.findFirst({ where: eq(payments.orderId, orderId) });
    const refundId = newId(IdPrefix.Refund);
    await db.insert(refunds).values({
      id: refundId,
      orderId,
      totalRefundPaise: pay!.amountPaise,
      status: 'succeeded',
      reason: 'characterization',
    });
    const legId = newId(IdPrefix.RefundDisbursement);
    await db.insert(refundDisbursements).values({
      id: legId,
      refundId,
      destination: 'original_tender',
      sourcePaymentId: pay!.id,
      amountPaise: pay!.amountPaise,
      status: 'succeeded',
      gatewayRef: 'rfnd_kit_1',
      settledAt: new Date(),
    });

    const out = await forceFailDisbursement(db, {
      disbursementId: legId,
      reason: 'ignored: the reason is not persisted anywhere',
      actor: { type: 'admin', id: world.adminId },
    });

    const legs = await db.select().from(refundDisbursements).where(eq(refundDisbursements.refundId, refundId));
    const original = legs.find((l) => l.id === legId)!;
    const retry = legs.find((l) => l.id === out.retryDisbursementId)!;
    expect(original.status).toBe('failed'); // money Razorpay already sent
    expect(retry.status).toBe('pending'); // and a second leg that will send it again
    expect(retry.amountPaise).toBe(original.amountPaise);
  });
});
