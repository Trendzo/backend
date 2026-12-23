/**
 * Phase 4.1 — the Razorpay webhook acknowledges only what it finished.
 *
 * Razorpay delivers at-least-once and retries any non-2xx for 24h. The receiver used to swallow a
 * handler failure and answer 200, so a capture whose work was lost was never re-delivered. Now: a
 * handler that throws answers 5xx and the event stays unfinished; a finished event is acknowledged
 * on replay without running again; an unmatched refund event stops being retried after an hour.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const spies = vi.hoisted(() => ({ notifyAllAdmins: vi.fn(async () => undefined) }));
vi.mock('@/shared/notify-admins.js', () => spies);
vi.mock('@/shared/orders/routing.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/orders/routing.js')>();
  return { ...actual, dispatchOrder: vi.fn(actual.dispatchOrder) };
});

import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { gatewayCaptureOrphans, gatewayEvents, payments } from '@/db/schema/index.js';
import { dispatchOrder } from '@/shared/orders/routing.js';
import { createMoneyWorld, orderRow, placeOrder, signedWebhook } from './helpers/money-kit.js';
import { testGateway } from './support/test-gateway.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
beforeEach(() => {
  spies.notifyAllAdmins.mockClear();
  vi.mocked(dispatchOrder).mockClear();
});

let eventSeq = 0;
const newEventId = () => `evt_test_${Date.now()}_${(eventSeq += 1)}`;

const deliver = (body: object, eventId: string | null) => {
  const { headers, payload } = signedWebhook(body);
  return app.inject({
    method: 'POST',
    url: '/api/v1/webhooks/razorpay',
    headers: { ...headers, ...(eventId ? { 'x-razorpay-event-id': eventId } : {}) },
    payload,
  });
};

const capturedEvent = (p: { id: string; orderId: string; amountPaise: number; currency?: string }) => ({
  event: 'payment.captured',
  created_at: Math.floor(Date.now() / 1000),
  payload: {
    payment: {
      entity: {
        id: p.id,
        order_id: p.orderId,
        amount: p.amountPaise,
        currency: p.currency ?? 'INR',
        status: 'captured',
      },
    },
  },
});

async function awaitingPaymentOrder() {
  const world = await createMoneyWorld(app);
  const { orderId } = await placeOrder(world, { awaitingPayment: true });
  const pay = (await db.query.payments.findFirst({ where: eq(payments.orderId, orderId) }))!;
  return { orderId, pay, gatewayOrderId: pay.gatewayOrderId! };
}

const eventRow = (eventId: string) =>
  db.query.gatewayEvents.findFirst({ where: eq(gatewayEvents.eventId, eventId) });

describe('a handler failure is never acknowledged', () => {
  it('answers 5xx and leaves the event unfinished; the redelivery resumes and finishes it', async () => {
    const { orderId, pay, gatewayOrderId } = await awaitingPaymentOrder();
    const gw = testGateway.capture({ gatewayOrderId });
    const eventId = newEventId();
    const body = capturedEvent({ id: gw.id, orderId: gatewayOrderId, amountPaise: pay.amountPaise });

    // The payment row commits, then routing blows up — a half-advanced paid order.
    vi.mocked(dispatchOrder).mockRejectedValueOnce(new Error('dispatch unavailable'));
    const first = await deliver(body, eventId);

    expect(first.statusCode).toBe(500);
    const afterFail = await eventRow(eventId);
    expect(afterFail?.processedAt).toBeNull();
    expect(afterFail?.lastError).toContain('dispatch unavailable');
    expect((await db.query.payments.findFirst({ where: eq(payments.id, pay.id) }))!.status).toBe('succeeded');
    expect((await orderRow(orderId)).acceptanceDeadlineAt).toBeNull(); // not dispatched yet

    // Razorpay re-delivers the same event: the work is finished from where it stopped.
    const retry = await deliver(body, eventId);

    expect(retry.statusCode).toBe(200);
    expect((await eventRow(eventId))?.processedAt).not.toBeNull();
    expect((await eventRow(eventId))?.attempts).toBe(2);
    expect((await orderRow(orderId)).acceptanceDeadlineAt).not.toBeNull();
    expect((await orderRow(orderId)).status).toBe('routing');
  });

  it('a finished event replays as a 200 that does no work', async () => {
    const { orderId, pay, gatewayOrderId } = await awaitingPaymentOrder();
    const gw = testGateway.capture({ gatewayOrderId });
    const eventId = newEventId();
    const body = capturedEvent({ id: gw.id, orderId: gatewayOrderId, amountPaise: pay.amountPaise });

    expect((await deliver(body, eventId)).statusCode).toBe(200);
    vi.mocked(dispatchOrder).mockClear();
    const replay = await deliver(body, eventId);

    expect(replay.statusCode).toBe(200);
    expect(JSON.parse(replay.body)).toMatchObject({ ok: true, duplicate: true });
    expect(dispatchOrder).not.toHaveBeenCalled();
    expect((await orderRow(orderId)).status).toBe('routing');
  });

  it('with no event-id header the signed body is the identity: a byte-identical replay is deduped', async () => {
    const { pay, gatewayOrderId } = await awaitingPaymentOrder();
    const gw = testGateway.capture({ gatewayOrderId });
    const body = capturedEvent({ id: gw.id, orderId: gatewayOrderId, amountPaise: pay.amountPaise });

    expect((await deliver(body, null)).statusCode).toBe(200);
    const replay = await deliver(body, null);

    expect(JSON.parse(replay.body)).toMatchObject({ duplicate: true });
  });

  it('payment.captured then order.paid for the SAME payment settle once (different event ids)', async () => {
    const { orderId, pay, gatewayOrderId } = await awaitingPaymentOrder();
    const gw = testGateway.capture({ gatewayOrderId });
    const body = capturedEvent({ id: gw.id, orderId: gatewayOrderId, amountPaise: pay.amountPaise });

    expect((await deliver(body, newEventId())).statusCode).toBe(200);
    expect((await deliver({ ...body, event: 'order.paid' }, newEventId())).statusCode).toBe(200);

    expect((await orderRow(orderId)).status).toBe('routing');
    const rows = await db.query.payments.findMany({ where: eq(payments.orderId, orderId) });
    expect(rows.filter((r) => r.status === 'succeeded')).toHaveLength(1);
    expect(await db.query.gatewayCaptureOrphans.findMany({ where: eq(gatewayCaptureOrphans.gatewayPaymentId, gw.id) })).toHaveLength(0);
  });
});

describe('what the signed payload claims is verified, not trusted', () => {
  it('a capture for the wrong amount is acknowledged but NOT applied; it is orphaned for refund', async () => {
    const { orderId, pay, gatewayOrderId } = await awaitingPaymentOrder();
    const gw = testGateway.capture({ gatewayOrderId, amountPaise: pay.amountPaise - 1 });

    const res = await deliver(
      capturedEvent({ id: gw.id, orderId: gatewayOrderId, amountPaise: pay.amountPaise - 1 }),
      newEventId(),
    );

    expect(res.statusCode).toBe(200); // handled: the money is being returned — a retry would change nothing
    expect((await orderRow(orderId)).status).toBe('pending');
    const orphans = await db.query.gatewayCaptureOrphans.findMany({ where: eq(gatewayCaptureOrphans.gatewayPaymentId, gw.id) });
    expect(orphans.map((o) => o.reason)).toEqual(['amount_mismatch']);
  });

  it('a capture for an unknown gateway order is recorded as an orphan (it used to vanish)', async () => {
    const gw = testGateway.capture({ gatewayOrderId: 'order_stranger', amountPaise: 9_900 });

    const res = await deliver(
      capturedEvent({ id: gw.id, orderId: 'order_stranger', amountPaise: 9_900 }),
      newEventId(),
    );

    expect(res.statusCode).toBe(200);
    const orphans = await db.query.gatewayCaptureOrphans.findMany({ where: eq(gatewayCaptureOrphans.gatewayPaymentId, gw.id) });
    expect(orphans.map((o) => [o.reason, o.amountPaise])).toEqual([['unknown_gateway_order', 9_900]]);
  });
});

describe('payment.failed', () => {
  it('fails the payment and moves the order in one step', async () => {
    const { orderId, pay, gatewayOrderId } = await awaitingPaymentOrder();

    const res = await deliver(
      { event: 'payment.failed', payload: { payment: { entity: { id: 'pay_failed_1', order_id: gatewayOrderId, error_code: 'BAD_REQUEST_ERROR' } } } },
      newEventId(),
    );

    expect(res.statusCode).toBe(200);
    expect((await db.query.payments.findFirst({ where: eq(payments.id, pay.id) }))!.status).toBe('failed');
    expect((await orderRow(orderId)).status).toBe('payment_failed');
  });
});

describe('refund.failed that matches no leg', () => {
  const failedRefundEvent = (ageSeconds: number) => ({
    event: 'refund.failed',
    created_at: Math.floor(Date.now() / 1000) - ageSeconds,
    payload: { refund: { entity: { id: `rfnd_unknown_${eventSeq}`, payment_id: 'pay_x', status: 'failed' } } },
  });

  it('a fresh one is retried (our own row may not have recorded the refund id yet): 5xx', async () => {
    const res = await deliver(failedRefundEvent(30), newEventId());

    expect(res.statusCode).toBe(500);
    expect(spies.notifyAllAdmins).not.toHaveBeenCalled();
  });

  it('after an hour it is acknowledged and the admins are told — Razorpay must not disable the webhook', async () => {
    const res = await deliver(failedRefundEvent(2 * 3600), newEventId());

    expect(res.statusCode).toBe(200);
    expect(spies.notifyAllAdmins).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining('no matching refund') }),
    );
  });
});

describe('signature still gates everything', () => {
  it('an unsigned delivery is rejected before any event is recorded', async () => {
    const eventId = newEventId();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/razorpay',
      headers: { 'content-type': 'application/json', 'x-razorpay-event-id': eventId, 'x-razorpay-signature': 'nope' },
      payload: JSON.stringify({ event: 'payment.captured' }),
    });

    expect(res.statusCode).toBe(400);
    expect(await eventRow(eventId)).toBeUndefined();
  });
});



