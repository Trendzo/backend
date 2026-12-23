/**
 * No path may pay a customer twice (advisor review of Phase 4):
 *   - an admin cannot force-fail a leg the gateway may already hold (in flight, or sent with a lost
 *     response) — the successor has a new key and would send the money again;
 *   - an orphan that was ever sent cannot be closed by hand while the gateway holds its refund;
 *   - a refund the gateway accepted but never reported on (a lost webhook) is finished by asking it;
 *   - a refund paid on a leg we had already failed is an alarm, not a silent no-op.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import {
  gatewayCaptureOrphans,
  moneyJobs,
  notifications,
  platformConfig,
  refundDisbursements,
  refunds,
} from '@/db/schema/index.js';
import { cancelOrder } from '@/shared/orders/cancel.js';
import { attemptOrphanRefund, recordOrphanCapture } from '@/shared/payments/orphan-capture.js';
import { forceFailDisbursementTx, resolveGatewayConfirmation } from '@/shared/refunds/force-fail.js';
import { syncInFlightRefunds } from '@/shared/refunds/sync-in-flight.js';
import { settleTenderLeg } from '@/shared/refunds/tender-leg.js';
import { auth, createMoneyWorld, drainJobs, placeOrder, retireOutboxBacklog, signedWebhook, type MoneyWorld } from './helpers/money-kit.js';
import { testGateway, type RefundScript } from './support/test-gateway.js';

let app: ReturnType<typeof buildApp>;
const THRESHOLD_KEY = 'approval_threshold_paise.refund_force_fail';
beforeAll(async () => {
  app = buildApp();
  await app.ready();
  await db.insert(platformConfig).values({ key: THRESHOLD_KEY, value: 10_000_000_000 }).onConflictDoUpdate({ target: platformConfig.key, set: { value: 10_000_000_000 } });
});
beforeEach(retireOutboxBacklog);
afterAll(async () => {
  await db.delete(platformConfig).where(eq(platformConfig.key, THRESHOLD_KEY));
  await app.close();
  await pool.end();
});

async function cancelledPaidOrder(script: RefundScript[] = []) {
  const world = await createMoneyWorld(app);
  const { orderId } = await placeOrder(world, {});
  testGateway.script.refund.push(...script);
  await cancelOrder(db, { orderId, actorType: 'consumer', actorId: world.consumerId, reason: 'test' });
  const refund = (await db.query.refunds.findFirst({ where: eq(refunds.orderId, orderId) }))!;
  const leg = (await db.query.refundDisbursements.findFirst({
    where: and(eq(refundDisbursements.refundId, refund.id), eq(refundDisbursements.destination, 'original_tender')),
  }))!;
  return { world, orderId, refund, leg };
}
const legRow = (id: string) => db.query.refundDisbursements.findFirst({ where: eq(refundDisbursements.id, id) });
const legsOf = (refundId: string) => db.select().from(refundDisbursements).where(eq(refundDisbursements.refundId, refundId));
const forceFail = (world: MoneyWorld, refundId: string, legId: string) =>
  app.inject({
    method: 'POST',
    url: `/api/v1/admin/refunds/${refundId}/disbursements/${legId}/force-fail`,
    headers: auth(world.adminToken),
    payload: { reason: 'looks stuck to me' },
  });
const refundEvent = (event: 'refund.processed' | 'refund.failed', entity: object) => {
  const { headers, payload } = signedWebhook({ event, created_at: Math.floor(Date.now() / 1000), payload: { refund: { entity } } });
  return app.inject({
    method: 'POST',
    url: '/api/v1/webhooks/razorpay',
    headers: { ...headers, 'x-razorpay-event-id': `evt_dp_${Date.now()}_${Math.random()}` },
    payload,
  });
};

describe('force-fail cannot orphan a refund the gateway holds', () => {
  it('a leg sent with a lost response (gateway applied it) is not failed — the successor would pay again', async () => {
    const { world, refund, leg } = await cancelledPaidOrder(['transient_after_accept']);
    await drainJobs();
    expect((await legRow(leg.id))!.status).toBe('pending'); // released after the lost response
    expect((await legRow(leg.id))!.attempts).toBe(1);

    const res = await forceFail(world, refund.id, leg.id);
    expect(res.statusCode).toBe(409);
    expect((await legRow(leg.id))!.status).toBe('pending');
    expect(await legsOf(refund.id)).toHaveLength(1);

    // The normal path then finds the refund by key and finishes it: ONE refund at the gateway.
    expect(await settleTenderLeg(db, leg.id)).toBe('succeeded');
    expect(testGateway.refundRequests).toHaveLength(1);
  });

  it('an accepted-but-pending leg is not failed while the gateway says the refund is pending', async () => {
    const { world, refund, leg } = await cancelledPaidOrder(['accept_pending']);
    await drainJobs();
    const held = (await legRow(leg.id))!;
    expect(held.status).toBe('processing');
    expect(held.gatewayRef).toMatch(/^rfnd_/);

    const res = await forceFail(world, refund.id, leg.id);
    expect(res.statusCode).toBe(409);
    expect((await legRow(leg.id))!.status).toBe('processing');
    expect(await legsOf(refund.id)).toHaveLength(1);
  });

  it('a send in progress right now is refused outright', async () => {
    const { world, refund, leg } = await cancelledPaidOrder();
    await db.update(refundDisbursements).set({ status: 'processing', claimedAt: new Date(), attempts: 1 }).where(eq(refundDisbursements.id, leg.id));
    const res = await forceFail(world, refund.id, leg.id);
    expect(res.statusCode).toBe(409);
    expect(await legsOf(refund.id)).toHaveLength(1);
  });

  it('a claim that died before sending, when the gateway has nothing, may be failed', async () => {
    const { world, refund, leg } = await cancelledPaidOrder();
    await db
      .update(refundDisbursements)
      .set({ status: 'processing', claimedAt: new Date(Date.now() - 3_600_000), attempts: 1 })
      .where(eq(refundDisbursements.id, leg.id));
    const res = await forceFail(world, refund.id, leg.id);
    expect(res.statusCode, res.body).toBe(200);
    expect((await legRow(leg.id))!.status).toBe('failed');
    expect(await legsOf(refund.id)).toHaveLength(2);
  });

  it('when the gateway cannot be asked, nothing is decided', async () => {
    const { world, refund, leg } = await cancelledPaidOrder(['transient_after_accept']);
    await drainJobs();
    testGateway.script.fetchOrderPayments = 'ok';
    const original = testGateway.findRefund.bind(testGateway);
    testGateway.findRefund = async () => {
      throw new Error('gateway down');
    };
    try {
      const res = await forceFail(world, refund.id, leg.id);
      expect(res.statusCode).toBe(502);
    } finally {
      testGateway.findRefund = original;
    }
    expect((await legRow(leg.id))!.status).toBe('pending');
    expect(await legsOf(refund.id)).toHaveLength(1);
  });
});

describe('a lost refund webhook does not strand a leg', () => {
  it('syncing asks the gateway: processed → succeeded, failed → failed + successor', async () => {
    const a = await cancelledPaidOrder(['accept_pending']);
    const b = await cancelledPaidOrder(['accept_pending']);
    await drainJobs();
    const refA = (await legRow(a.leg.id))!;
    const refB = (await legRow(b.leg.id))!;
    expect([refA.status, refB.status]).toEqual(['processing', 'processing']);
    testGateway.refunds.get(refA.gatewayRef!)!.status = 'processed';
    testGateway.refunds.get(refB.gatewayRef!)!.status = 'failed';

    // Still pending locally and the webhook never came: the periodic sync finishes both.
    const r = await syncInFlightRefunds(db, { olderThanMs: 0 });
    expect(r.finished).toBeGreaterThanOrEqual(2);
    expect((await legRow(a.leg.id))!.status).toBe('succeeded');
    expect((await legRow(b.leg.id))!.status).toBe('failed');
    expect(await legsOf(b.refund.id)).toHaveLength(2);
  });

  it('an admin Retry on an in-flight leg syncs it instead of reporting "in flight"', async () => {
    const { leg } = await cancelledPaidOrder(['accept_pending']);
    await drainJobs();
    const ref = (await legRow(leg.id))!.gatewayRef!;
    expect(await settleTenderLeg(db, leg.id)).toBe('processing');
    testGateway.refunds.get(ref)!.status = 'processed';
    expect(await settleTenderLeg(db, leg.id)).toBe('succeeded');
    expect(testGateway.refundRequests, 'syncing never sends').toHaveLength(1);
  });

  it('an orphan refund accepted but never reported finishes the same way', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, { awaitingPayment: true });
    testGateway.script.refund.push('accept_pending');
    const { orphanId } = await recordOrphanCapture(db, {
      gatewayOrderId: 'order_x',
      gatewayPaymentId: `pay_dp_${Date.now()}`,
      orderId,
      amountPaise: 12_345,
      reason: 'order_terminal',
    });
    await drainJobs();
    const held = (await db.query.gatewayCaptureOrphans.findFirst({ where: eq(gatewayCaptureOrphans.id, orphanId) }))!;
    expect(held.status).toBe('refund_initiated');
    testGateway.refunds.get(held.gatewayRefundRef!)!.status = 'processed';

    expect(await attemptOrphanRefund(db, orphanId)).toBe('refunded');
    expect((await db.query.gatewayCaptureOrphans.findFirst({ where: eq(gatewayCaptureOrphans.id, orphanId) }))!.status).toBe('refunded');
  });
});

describe('orphan resolve-by-hand cannot hide a refund the gateway holds', () => {
  async function sentOrphan(script: RefundScript[]) {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, { awaitingPayment: true });
    testGateway.script.refund.push(...script);
    const { orphanId } = await recordOrphanCapture(db, {
      gatewayOrderId: 'order_y',
      gatewayPaymentId: `pay_dr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      orderId,
      amountPaise: 5_000,
      reason: 'order_terminal',
    });
    await drainJobs();
    return { world, orphanId };
  }
  const resolve = (world: MoneyWorld, id: string) =>
    app.inject({ method: 'POST', url: `/api/v1/admin/payment-orphans/${id}/resolve`, headers: auth(world.adminToken), payload: { note: 'handled elsewhere' } });

  it('a lost response (gateway applied it, we saw an error) is not closed by hand', async () => {
    const { world, orphanId } = await sentOrphan(['transient_after_accept']);
    const row = (await db.query.gatewayCaptureOrphans.findFirst({ where: eq(gatewayCaptureOrphans.id, orphanId) }))!;
    expect(row.status).toBe('open');
    expect(row.attempts).toBe(1);

    const res = await resolve(world, orphanId);
    expect(res.statusCode).toBe(409);
    expect((await db.query.gatewayCaptureOrphans.findFirst({ where: eq(gatewayCaptureOrphans.id, orphanId) }))!.status).toBe('open');
  });

  it('a refund the gateway reports failed may be closed by hand', async () => {
    const { world, orphanId } = await sentOrphan(['reject']);
    const row = (await db.query.gatewayCaptureOrphans.findFirst({ where: eq(gatewayCaptureOrphans.id, orphanId) }))!;
    expect(row.status).toBe('refund_failed');
    const res = await resolve(world, orphanId);
    expect(res.statusCode, res.body).toBe(200);
  });
});

describe('the double-pay signal is raised, not swallowed', () => {
  it('refund.processed for a leg we had already failed alerts the admins', async () => {
    const { world, leg } = await cancelledPaidOrder(['accept_pending']);
    await drainJobs();
    const held = (await legRow(leg.id))!;
    // The gateway bounced it (webhook), the leg failed and re-queued…
    testGateway.refunds.get(held.gatewayRef!)!.status = 'failed';
    expect((await refundEvent('refund.failed', { id: held.gatewayRef, payment_id: 'pay_x', notes: { disbursementId: leg.id } })).statusCode).toBe(200);
    expect((await legRow(leg.id))!.status).toBe('failed');

    // …then the same refund is reported processed after all.
    const before = await db.select().from(notifications);
    const res = await refundEvent('refund.processed', { id: held.gatewayRef, payment_id: 'pay_x', notes: { disbursementId: leg.id } });
    expect(res.statusCode).toBe(200);
    const after = await db.select().from(notifications);
    expect(after.some((n) => n.title.includes('possible double refund')), 'an alert was raised').toBe(true);
    expect(after.length).toBeGreaterThan(before.length);
    void world;
  });
});

describe('a decision made on stale facts is void', () => {
  it('a send that begins AFTER the gateway was asked voids a force-fail decided on "nothing there"', async () => {
    const { world, refund, leg } = await cancelledPaidOrder();
    await db
      .update(refundDisbursements)
      .set({ status: 'processing', claimedAt: new Date(Date.now() - 3_600_000), attempts: 1 })
      .where(eq(refundDisbursements.id, leg.id));
    const input = { disbursementId: leg.id, reason: 'dead claim', actor: { type: 'admin' as const, id: world.adminId } };

    const confirmation = await resolveGatewayConfirmation(db, input);
    expect(confirmation.gatewayConfirmed).toBe(true);

    // The outbox reclaims the dead claim and starts a send while the admin's transaction is pending.
    await db.update(refundDisbursements).set({ claimedAt: new Date(), attempts: 2 }).where(eq(refundDisbursements.id, leg.id));

    await expect(
      db.transaction((tx) => forceFailDisbursementTx(tx, { ...input, ...confirmation })),
    ).rejects.toMatchObject({ httpStatus: 409 });
    expect((await legRow(leg.id))!.status).toBe('processing');
    expect(await legsOf(refund.id)).toHaveLength(1);
  });
});

describe('an orphan whose refund bounced can be refunded again', () => {
  it('retry after a refund.failed sends a NEW refund — the bounced one is not found and re-reported', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, { awaitingPayment: true });
    testGateway.script.refund.push('accept_pending');
    const { orphanId } = await recordOrphanCapture(db, {
      gatewayOrderId: 'order_z',
      gatewayPaymentId: `pay_bounce_${Date.now()}`,
      orderId,
      amountPaise: 7_000,
      reason: 'order_terminal',
    });
    await drainJobs();
    const held = (await db.query.gatewayCaptureOrphans.findFirst({ where: eq(gatewayCaptureOrphans.id, orphanId) }))!;
    expect(held.status).toBe('refund_initiated');

    testGateway.refunds.get(held.gatewayRefundRef!)!.status = 'failed';
    const failed = await refundEvent('refund.failed', { id: held.gatewayRefundRef, payment_id: held.gatewayPaymentId, notes: { disbursementId: orphanId } });
    expect(failed.statusCode).toBe(200);
    expect((await db.query.gatewayCaptureOrphans.findFirst({ where: eq(gatewayCaptureOrphans.id, orphanId) }))!.status).toBe('refund_failed');

    const outcome = await attemptOrphanRefund(db, orphanId);
    expect(outcome).toBe('refunded');
    expect(testGateway.refundRequests).toHaveLength(2);
    expect(new Set(testGateway.refundRequests.map((r) => r.key)).size, 'a distinct key per attempt').toBe(2);
  });

  it('a refund that bounces twice is retryable twice', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, { awaitingPayment: true });
    testGateway.script.refund.push('reject', 'reject');
    const { orphanId } = await recordOrphanCapture(db, {
      gatewayOrderId: 'order_w',
      gatewayPaymentId: `pay_twice_${Date.now()}`,
      orderId,
      amountPaise: 3_000,
      reason: 'order_terminal',
    });
    await drainJobs();
    expect(await attemptOrphanRefund(db, orphanId)).toBe('refund_failed');
    expect(await attemptOrphanRefund(db, orphanId)).toBe('refunded');
  });
});
