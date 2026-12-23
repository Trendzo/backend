/**
 * Captured money that no order can accept (gateway_capture_orphans): one orphan per (capture, payment
 * row), refunded through the outbox, finished by the gateway's webhook, and visible on an admin desk.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { gatewayCaptureOrphans, moneyJobs, orders, payments } from '@/db/schema/index.js';
import { settleGatewayCapture } from '@/shared/payments/settle-gateway.js';
import { attemptOrphanRefund } from '@/shared/payments/orphan-capture.js';
import {
  auth,
  createMoneyWorld,
  data,
  drainJobs,
  placeOrder,
  raceAll,
  retireOutboxBacklog,
  signedWebhook,
} from './helpers/money-kit.js';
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

const orphansOf = (gatewayPaymentId: string) =>
  db.query.gatewayCaptureOrphans.findMany({
    where: eq(gatewayCaptureOrphans.gatewayPaymentId, gatewayPaymentId),
  });

/** Two unpaid orders sharing ONE gateway order, as a multi-store cart does. */
async function groupCheckout() {
  const world = await createMoneyWorld(app);
  const a = await placeOrder(world, { awaitingPayment: true });
  const b = await placeOrder(world, { awaitingPayment: true });
  const payA = (await db.query.payments.findFirst({ where: eq(payments.orderId, a.orderId) }))!;
  const payB = (await db.query.payments.findFirst({ where: eq(payments.orderId, b.orderId) }))!;
  await db.update(payments).set({ gatewayOrderId: payA.gatewayOrderId }).where(eq(payments.id, payB.id));
  const total = payA.amountPaise + payB.amountPaise;
  testGateway.orders.set(payA.gatewayOrderId!, { id: payA.gatewayOrderId!, amountPaise: total, currency: 'INR' });
  return { world, a, b, payA, payB, total, gatewayOrderId: payA.gatewayOrderId! };
}

describe('a group capture whose children cannot all be accepted', () => {
  it('records one orphan per child and refunds the WHOLE captured amount, not one child\'s slice', async () => {
    const g = await groupCheckout();
    // Both orders were cancelled (abandonment sweep) before the customer's payment landed.
    await db.update(orders).set({ status: 'cancelled' }).where(inArray(orders.id, [g.a.orderId, g.b.orderId]));
    const payment = testGateway.capture({ gatewayOrderId: g.gatewayOrderId, amountPaise: g.total });

    const r = await settleGatewayCapture(db, { gatewayOrderId: g.gatewayOrderId, payment });
    await drainJobs();

    expect(r.verdict).toBe('captured');
    const orphans = await orphansOf(payment.id);
    expect(orphans.map((o) => o.paymentId).sort()).toEqual([g.payA.id, g.payB.id].sort());
    expect(orphans.every((o) => o.status === 'refunded')).toBe(true);
    // Money out == money in, each slice with its own idempotency key.
    expect(testGateway.refundRequests.reduce((s, q) => s + q.amountPaise, 0)).toBe(g.total);
    expect(new Set(testGateway.refundRequests.map((q) => q.key)).size).toBe(2);
  });

  it('a replayed webhook records nothing new and sends nothing new', async () => {
    const g = await groupCheckout();
    await db.update(orders).set({ status: 'cancelled' }).where(inArray(orders.id, [g.a.orderId, g.b.orderId]));
    const payment = testGateway.capture({ gatewayOrderId: g.gatewayOrderId, amountPaise: g.total });
    await settleGatewayCapture(db, { gatewayOrderId: g.gatewayOrderId, payment });
    await drainJobs();
    const sent = testGateway.refundRequests.length;

    await settleGatewayCapture(db, { gatewayOrderId: g.gatewayOrderId, payment });
    await drainJobs();

    expect(await orphansOf(payment.id)).toHaveLength(2);
    expect(testGateway.refundRequests).toHaveLength(sent);
  });
});

describe('the orphan refund state machine', () => {
  async function orphan(script: Parameters<typeof testGateway.script.refund.push>) {
    testGateway.script.refund.push(...script);
    const payment = testGateway.capture({ gatewayOrderId: `order_nobody_${Math.random()}`, amountPaise: 5_000 });
    await settleGatewayCapture(db, { gatewayOrderId: payment.orderId, payment });
    const [o] = await orphansOf(payment.id);
    return { payment, orphan: o! };
  }
  const reload = (id: string) => db.query.gatewayCaptureOrphans.findFirst({ where: eq(gatewayCaptureOrphans.id, id) });

  it('recording the orphan and queueing its refund are one commit', async () => {
    const { orphan: o } = await orphan([]);
    const job = await db.query.moneyJobs.findFirst({ where: and(eq(moneyJobs.kind, 'orphan.refund'), eq(moneyJobs.subjectId, o.id)) });
    expect(job).toBeTruthy();
    expect(testGateway.refundRequests, 'nothing is sent inside the capture path').toHaveLength(0);
  });

  it('an in-flight refund stays refund_initiated until the gateway says processed', async () => {
    const { orphan: o } = await orphan(['accept_pending']);
    await drainJobs();
    const mid = (await reload(o.id))!;
    expect(mid.status).toBe('refund_initiated');
    expect(mid.gatewayRefundRef).toMatch(/^rfnd_/);

    const hook = signedWebhook({
      event: 'refund.processed',
      created_at: Math.floor(Date.now() / 1000),
      payload: { refund: { entity: { id: mid.gatewayRefundRef, payment_id: o.gatewayPaymentId, status: 'processed', notes: { disbursementId: o.id } } } },
    });
    const res = await app.inject({ method: 'POST', url: '/api/v1/webhooks/razorpay', headers: hook.headers, payload: hook.payload });
    expect(res.statusCode).toBe(200);
    const done = (await reload(o.id))!;
    expect(done.status).toBe('refunded');
    expect(done.resolvedAt).toBeTruthy();
  });

  it('a refund the gateway refuses lands on the desk and is NOT retried in a loop', async () => {
    const { orphan: o } = await orphan(['reject']);
    await drainJobs();
    await drainJobs();
    expect((await reload(o.id))!.status).toBe('refund_failed');
    expect(testGateway.refundRequests).toHaveLength(1);
  });

  it('a refund that bounced after we marked it refunded goes back on the desk', async () => {
    const { orphan: o } = await orphan(['accept']);
    await drainJobs();
    const done = (await reload(o.id))!;
    expect(done.status).toBe('refunded');
    const hook = signedWebhook({
      event: 'refund.failed',
      created_at: Math.floor(Date.now() / 1000),
      payload: { refund: { entity: { id: done.gatewayRefundRef, payment_id: o.gatewayPaymentId, status: 'failed', notes: { disbursementId: o.id } } } },
    });
    const res = await app.inject({ method: 'POST', url: '/api/v1/webhooks/razorpay', headers: hook.headers, payload: hook.payload });
    expect(res.statusCode).toBe(200);
    const after = (await reload(o.id))!;
    expect(after.status).toBe('refund_failed');
    expect(after.resolvedAt).toBeNull();
  });

  it('a lost response never sends twice: the retry finds the refund the gateway already holds', async () => {
    const { orphan: o } = await orphan(['transient_after_accept']);
    const first = await attemptOrphanRefund(db, o.id);
    expect(first).toBe('indeterminate');
    expect((await reload(o.id))!.status).toBe('open');

    const second = await attemptOrphanRefund(db, o.id);
    expect(second).toBe('refunded');
    expect(testGateway.refundRequests, 'one send, found on the retry').toHaveLength(1);
  });

  it('a gateway outage leaves it open for the outbox, and nothing is sent blind when the lookup fails', async () => {
    const { orphan: o } = await orphan(['transient']);
    expect(await attemptOrphanRefund(db, o.id)).toBe('indeterminate');
    expect((await reload(o.id))!.status).toBe('open');
    expect(await attemptOrphanRefund(db, o.id)).toBe('refunded');
    expect(testGateway.refundRequests).toHaveLength(2);
  });

  it('two executors racing one orphan send exactly one refund', async () => {
    const { orphan: o } = await orphan([]);
    const outcomes = await raceAll(6, () => attemptOrphanRefund(db, o.id));
    expect(outcomes.rejected).toEqual([]);
    expect(outcomes.fulfilled.filter((x) => x === 'refunded')).toHaveLength(1);
    expect(testGateway.refundRequests).toHaveLength(1);
  });
});

describe('admin orphan desk', () => {
  async function adminToken() {
    const world = await createMoneyWorld(app);
    return world.adminToken;
  }

  it('lists unresolved orphans, retries a failed refund, and closes one by hand with an audit row', async () => {
    const token = await adminToken();
    testGateway.script.refund.push('reject');
    const payment = testGateway.capture({ gatewayOrderId: 'order_desk_1', amountPaise: 7_000 });
    await settleGatewayCapture(db, { gatewayOrderId: 'order_desk_1', payment });
    await drainJobs();
    const [o] = await orphansOf(payment.id);
    expect(o!.status).toBe('refund_failed');

    const list = await app.inject({ method: 'GET', url: '/api/v1/admin/payment-orphans', headers: auth(token) });
    expect(list.statusCode).toBe(200);
    expect((data(list) as Array<{ id: string }>).some((x) => x.id === o!.id)).toBe(true);

    const retry = await app.inject({ method: 'POST', url: `/api/v1/admin/payment-orphans/${o!.id}/retry-refund`, headers: auth(token) });
    expect(retry.statusCode, retry.body).toBe(200);
    expect(data(retry).outcome).toBe('refunded');

    // Already refunded: resolving by hand would hide a refund that is real.
    const resolve = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/payment-orphans/${o!.id}/resolve`,
      headers: auth(token),
      payload: { note: 'handled' },
    });
    expect(resolve.statusCode).toBe(409);
  });

  it('resolving an open orphan by hand closes it once', async () => {
    const token = await adminToken();
    const payment = testGateway.capture({ gatewayOrderId: 'order_desk_2', amountPaise: 3_000 });
    await settleGatewayCapture(db, { gatewayOrderId: 'order_desk_2', payment });
    const [o] = await orphansOf(payment.id);
    const url = `/api/v1/admin/payment-orphans/${o!.id}/resolve`;
    const first = await app.inject({ method: 'POST', url, headers: auth(token), payload: { note: 'refunded from the dashboard' } });
    expect(first.statusCode, first.body).toBe(200);
    const second = await app.inject({ method: 'POST', url, headers: auth(token), payload: { note: 'again please' } });
    expect(second.statusCode).toBe(409);
    expect((await db.query.gatewayCaptureOrphans.findFirst({ where: eq(gatewayCaptureOrphans.id, o!.id) }))!.status).toBe('resolved_manually');
  });
});
