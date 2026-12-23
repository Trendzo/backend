/**
 * The refund leg state machine: pending → processing (claimed) → succeeded | failed, driven by ONE
 * executor (the outbox job `refund.tender_leg`) and finished by the gateway's own webhook.
 * Covers the findings PAY-F2 (double-send / lost response), PAY-F3 (sync rejection dead-end),
 * PAY-F4 (force-fail of money that already landed) and PAY-F5 (double-click retry, fake outcome).
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import {
  auditLog,
  consumerWallets,
  loyaltyTransactions,
  moneyJobs,
  platformConfig,
  refundDisbursements,
  refunds,
  walletTransactions,
} from '@/db/schema/index.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { creditBackOnRefund } from '@/shared/loyalty/grant.js';
import { cancelOrder } from '@/shared/orders/cancel.js';
import { retryDisbursement } from '@/shared/refunds/retry.js';
import { settleTenderLeg } from '@/shared/refunds/tender-leg.js';
import {
  auth,
  createMoneyWorld,
  data,
  drainJobs,
  placeOrder,
  raceAll,
  retireOutboxBacklog,
  signedWebhook,
  type MoneyWorld,
} from './helpers/money-kit.js';
import { testGateway, type RefundScript } from './support/test-gateway.js';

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

/** A paid UPI order, cancelled: one refund with one original-tender leg, queued but not yet sent. */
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
const refundRow = (id: string) => db.query.refunds.findFirst({ where: eq(refunds.id, id) });

const deliverRefundEvent = (event: 'refund.processed' | 'refund.failed', entity: object, eventId: string) => {
  const { headers, payload } = signedWebhook({
    event,
    created_at: Math.floor(Date.now() / 1000),
    payload: { refund: { entity } },
  });
  return app.inject({
    method: 'POST',
    url: '/api/v1/webhooks/razorpay',
    headers: { ...headers, 'x-razorpay-event-id': eventId },
    payload,
  });
};
let evt = 0;
const eventId = () => `evt_leg_${Date.now()}_${(evt += 1)}`;

describe('queued with the refund, executed by the outbox', () => {
  it('the cancel commits the leg AND its job; nothing reaches the gateway until the worker runs', async () => {
    const { leg } = await cancelledPaidOrder();
    expect(leg.status).toBe('pending');
    const job = await db.query.moneyJobs.findFirst({
      where: and(eq(moneyJobs.kind, 'refund.tender_leg'), eq(moneyJobs.subjectId, leg.id)),
    });
    expect(job?.status).toBe('pending');
    expect(testGateway.refundRequests).toHaveLength(0);
  });

  it('the worker sends the refund once and settles the leg and its parent', async () => {
    const { leg, refund } = await cancelledPaidOrder();
    await drainJobs();
    await drainJobs();

    expect(testGateway.refundRequests).toHaveLength(1);
    expect(testGateway.refundRequests[0]).toMatchObject({ key: leg.id, amountPaise: leg.amountPaise });
    const done = (await legRow(leg.id))!;
    expect(done.status).toBe('succeeded');
    expect(done.gatewayRef).toMatch(/^rfnd_/);
    expect(done.attempts).toBe(1);
    expect((await refundRow(refund.id))!.status).toBe('succeeded');
  });
});

describe('what the gateway answers', () => {
  it('accepted-but-pending stays processing (money not back yet) until refund.processed arrives; a replay is a no-op', async () => {
    const { leg, refund } = await cancelledPaidOrder(['accept_pending']);
    await drainJobs();
    const mid = (await legRow(leg.id))!;
    expect(mid.status).toBe('processing');
    expect(mid.gatewayRef).toMatch(/^rfnd_/);
    expect((await refundRow(refund.id))!.status).not.toBe('succeeded');

    const entity = { id: mid.gatewayRef, payment_id: 'pay_x', status: 'processed', notes: { disbursementId: leg.id } };
    expect((await deliverRefundEvent('refund.processed', entity, eventId())).statusCode).toBe(200);
    expect((await legRow(leg.id))!.status).toBe('succeeded');
    expect((await refundRow(refund.id))!.status).toBe('succeeded');

    // A second delivery (new event id, same facts) changes nothing.
    expect((await deliverRefundEvent('refund.processed', entity, eventId())).statusCode).toBe(200);
    expect((await legRow(leg.id))!.status).toBe('succeeded');
    expect(testGateway.refundRequests).toHaveLength(1);
  });

  it('a definitive rejection fails the leg, chains ONE successor for the desk, and is never retried automatically', async () => {
    const { leg, refund } = await cancelledPaidOrder(['reject']);
    await drainJobs();
    await drainJobs();

    const failed = (await legRow(leg.id))!;
    expect(failed.status).toBe('failed');
    expect(failed.failureCode).toBe('bad_request_error');
    const legs = await db.select().from(refundDisbursements).where(eq(refundDisbursements.refundId, refund.id));
    const successor = legs.find((l) => l.previousDisbursementId === leg.id)!;
    expect(successor.status).toBe('pending');
    expect(successor.amountPaise).toBe(leg.amountPaise);
    expect(legs.filter((l) => l.destination === 'original_tender')).toHaveLength(2);
    // The desk, not a loop: the successor has no job and the gateway saw exactly one request.
    expect(testGateway.refundRequests).toHaveLength(1);
    expect(
      await db.query.moneyJobs.findFirst({
        where: and(eq(moneyJobs.kind, 'refund.tender_leg'), eq(moneyJobs.subjectId, successor.id)),
      }),
    ).toBeUndefined();
    expect((await refundRow(refund.id))!.status).not.toBe('succeeded');
  });

  it('a timeout before the gateway acted is released and retried by the outbox, sending the second time', async () => {
    const { leg } = await cancelledPaidOrder(['transient']);
    const first = await drainJobs();
    expect(first.retried).toBe(1);
    const released = (await legRow(leg.id))!;
    expect(released.status).toBe('pending');
    expect(released.claimedAt).toBeNull();

    await db.update(moneyJobs).set({ nextRunAt: new Date() }).where(and(eq(moneyJobs.kind, 'refund.tender_leg'), eq(moneyJobs.subjectId, leg.id)));
    await drainJobs();
    expect((await legRow(leg.id))!.status).toBe('succeeded');
    expect(testGateway.refundRequests).toHaveLength(2);
  });

  it('a LOST RESPONSE after the gateway applied the refund is found on retry, never sent twice', async () => {
    const { leg } = await cancelledPaidOrder(['transient_after_accept']);
    await drainJobs();
    expect((await legRow(leg.id))!.status).toBe('pending');

    await db.update(moneyJobs).set({ nextRunAt: new Date() }).where(and(eq(moneyJobs.kind, 'refund.tender_leg'), eq(moneyJobs.subjectId, leg.id)));
    await drainJobs();

    const done = (await legRow(leg.id))!;
    expect(done.status).toBe('succeeded');
    expect(done.gatewayRef).toMatch(/^rfnd_/);
    expect(testGateway.refundRequests, 'one send; the retry looked it up').toHaveLength(1);
  });
});

describe('one executor at a time', () => {
  it('six workers racing one leg send exactly one refund', async () => {
    const { leg } = await cancelledPaidOrder();
    const r = await raceAll(6, () => settleTenderLeg(db, leg.id));
    expect(r.rejected).toEqual([]);
    expect(testGateway.refundRequests).toHaveLength(1);
    expect(r.fulfilled.filter((o) => o === 'succeeded').length).toBeGreaterThanOrEqual(1);
    expect((await legRow(leg.id))!.status).toBe('succeeded');
  });

  it('a live claim is respected; a dead executor\'s claim (no gateway ref, past the timeout) is reclaimed', async () => {
    const { leg } = await cancelledPaidOrder();
    await db.update(refundDisbursements).set({ status: 'processing', claimedAt: new Date() }).where(eq(refundDisbursements.id, leg.id));
    expect(await settleTenderLeg(db, leg.id)).toBe('in_flight');
    expect(testGateway.refundRequests).toHaveLength(0);

    await db
      .update(refundDisbursements)
      .set({ claimedAt: new Date(Date.now() - 11 * 60_000) })
      .where(eq(refundDisbursements.id, leg.id));
    expect(await settleTenderLeg(db, leg.id)).toBe('succeeded');
    expect(testGateway.refundRequests).toHaveLength(1);
  });
});

describe("the gateway's own refund.failed", () => {
  it('finds the leg by the key we stamped even before our row recorded the refund id, fails it and chains one successor', async () => {
    const { leg, refund } = await cancelledPaidOrder();
    const entity = { id: 'rfnd_early_bird', payment_id: 'pay_x', status: 'failed', notes: { disbursementId: leg.id } };

    expect((await deliverRefundEvent('refund.failed', entity, eventId())).statusCode).toBe(200);
    // Redelivered under another event id: still exactly one successor.
    expect((await deliverRefundEvent('refund.failed', entity, eventId())).statusCode).toBe(200);

    const legs = await db.select().from(refundDisbursements).where(eq(refundDisbursements.refundId, refund.id));
    expect((await legRow(leg.id))!.status).toBe('failed');
    expect(legs.filter((l) => l.previousDisbursementId === leg.id)).toHaveLength(1);
  });

  it('can fail a leg that had already succeeded — the gateway is the authority that it bounced', async () => {
    const { leg } = await cancelledPaidOrder();
    await drainJobs();
    const done = (await legRow(leg.id))!;
    expect(done.status).toBe('succeeded');

    const entity = { id: done.gatewayRef, payment_id: 'pay_x', status: 'failed', notes: { disbursementId: leg.id } };
    expect((await deliverRefundEvent('refund.failed', entity, eventId())).statusCode).toBe(200);
    expect((await legRow(leg.id))!.status).toBe('failed');
  });
});

describe('admin force-fail (PAY-F4)', () => {
  const THRESHOLD_KEY = 'approval_threshold_paise.refund_force_fail';
  const setThreshold = (paise: number | null) =>
    paise === null
      ? db.delete(platformConfig).where(eq(platformConfig.key, THRESHOLD_KEY))
      : db.insert(platformConfig).values({ key: THRESHOLD_KEY, value: paise }).onConflictDoUpdate({ target: platformConfig.key, set: { value: paise } });
  // One admin acting alone (below the threshold) unless a test is about the second admin.
  beforeEach(() => setThreshold(10_000_000_000));
  afterAll(() => setThreshold(null));

  const forceFail = (world: MoneyWorld, refundId: string, legId: string, payload: object) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${refundId}/disbursements/${legId}/force-fail`,
      headers: auth(world.adminToken),
      payload,
    });

  it('refuses to fail money the gateway already delivered — it would be sent a second time', async () => {
    const { world, leg, refund } = await cancelledPaidOrder();
    await drainJobs();

    const res = await forceFail(world, refund.id, leg.id, { reason: 'customer says it did not arrive' });
    expect(res.statusCode).toBe(409);
    expect((await legRow(leg.id))!.status).toBe('succeeded');
    const legs = await db.select().from(refundDisbursements).where(eq(refundDisbursements.refundId, refund.id));
    expect(legs, 'no successor was created').toHaveLength(1);
  });

  it('at or above the threshold it needs a SECOND admin, and the approval is bound to this leg', async () => {
    const { world, leg, refund } = await cancelledPaidOrder();
    await setThreshold(0);

    const asked = await forceFail(world, refund.id, leg.id, { reason: 'stuck, verified at the gateway' });
    expect(asked.statusCode).toBe(403);
    const approvalId = JSON.parse(asked.body).error.details?.approvalId as string;
    expect(approvalId).toBeTruthy();
    expect((await legRow(leg.id))!.status).toBe('pending');

    // The requester cannot approve their own request.
    const self = await app.inject({ method: 'POST', url: `/api/v1/admin/money-approvals/${approvalId}/approve`, headers: auth(world.adminToken), payload: {} });
    expect(self.statusCode).toBeGreaterThanOrEqual(400);

    const checker = await createMoneyWorld(app);
    const approved = await app.inject({ method: 'POST', url: `/api/v1/admin/money-approvals/${approvalId}/approve`, headers: auth(checker.adminToken), payload: {} });
    expect(approved.statusCode, approved.body).toBe(200);

    const done = await forceFail(world, refund.id, leg.id, { reason: 'stuck, verified at the gateway', approvalId });
    expect(done.statusCode, done.body).toBe(200);
    expect((await legRow(leg.id))!.status).toBe('failed');
  });

  it('allows it once the gateway itself reports the refund failed, and records who and why', async () => {
    const { world, leg, refund } = await cancelledPaidOrder();
    await drainJobs();
    const done = (await legRow(leg.id))!;
    testGateway.refunds.get(done.gatewayRef!)!.status = 'failed';

    const res = await forceFail(world, refund.id, leg.id, { reason: 'bounced at the bank' });
    expect(res.statusCode, res.body).toBe(200);

    const failed = (await legRow(leg.id))!;
    expect(failed.status).toBe('failed');
    expect(failed.settlementNote).toBe('bounced at the bank');
    expect(failed.settledByActorId).toBe(world.adminId);
    const audit = await db.query.auditLog.findFirst({
      where: and(eq(auditLog.action, 'refund.force_fail'), eq(auditLog.resourceId, leg.id)),
    });
    expect(audit?.actorId).toBe(world.adminId);
  });

  it('failing a stuck pending leg is allowed and audited in the same transaction', async () => {
    const { world, leg, refund } = await cancelledPaidOrder();
    const res = await forceFail(world, refund.id, leg.id, { reason: 'verified at the gateway: never created' });
    expect(res.statusCode, res.body).toBe(200);
    expect((await legRow(leg.id))!.status).toBe('failed');
    expect(await db.query.auditLog.findFirst({ where: and(eq(auditLog.action, 'refund.force_fail'), eq(auditLog.resourceId, leg.id)) })).toBeTruthy();
  });
});

describe('admin retry (PAY-F5)', () => {
  async function pendingWalletLeg() {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    const refundId = newId(IdPrefix.Refund);
    await db.insert(refunds).values({ id: refundId, orderId, totalRefundPaise: 1_000, status: 'processing', reason: 'test' });
    const legId = newId(IdPrefix.RefundDisbursement);
    await db.insert(refundDisbursements).values({
      id: legId,
      refundId,
      destination: 'wallet',
      sourcePaymentId: null,
      amountPaise: 1_000,
      status: 'pending',
    });
    return { world, legId };
  }
  const walletBalance = async (consumerId: string) =>
    (await db.query.consumerWallets.findFirst({ where: eq(consumerWallets.consumerId, consumerId) }))?.balancePaise ?? 0;

  it('a double click credits the wallet exactly once', async () => {
    const { world, legId } = await pendingWalletLeg();
    const before = await walletBalance(world.consumerId);

    const r = await raceAll(6, () => retryDisbursement(db, { disbursementId: legId, actor: { type: 'admin', id: world.adminId } }));

    expect(r.fulfilled).toHaveLength(1);
    expect(r.rejected).toHaveLength(5);
    expect(await walletBalance(world.consumerId)).toBe(before + 1_000);
    const credits = await db
      .select()
      .from(walletTransactions)
      .where(eq(walletTransactions.refRefundId, (await legRow(legId))!.refundId));
    expect(credits).toHaveLength(1);
  });

  it('reports what really happened for a gateway leg: in flight is not "succeeded"', async () => {
    const { world, leg, refund } = await cancelledPaidOrder(['reject']);
    await drainJobs(); // fails the first leg and chains a successor
    const successor = (await db.select().from(refundDisbursements).where(eq(refundDisbursements.refundId, refund.id))).find((l) => l.previousDisbursementId === leg.id)!;
    testGateway.script.refund.push('accept_pending');

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${refund.id}/disbursements/${successor.id}/retry`,
      headers: auth(world.adminToken),
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(data(res).outcome).toBe('processing');
    expect((await legRow(successor.id))!.status).toBe('processing');
  });

  it('a gateway that refuses again surfaces as an error, not a fake success', async () => {
    const { world, leg, refund } = await cancelledPaidOrder(['reject']);
    await drainJobs();
    const successor = (await db.select().from(refundDisbursements).where(eq(refundDisbursements.refundId, refund.id))).find((l) => l.previousDisbursementId === leg.id)!;
    testGateway.script.refund.push('reject');
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/refunds/${refund.id}/disbursements/${successor.id}/retry`,
      headers: auth(world.adminToken),
    });
    expect(res.statusCode).toBe(502);
  });
});

describe('loyalty credit-back is idempotent per refund', () => {
  it('a redelivered job does not credit the points twice', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    const refundId = newId(IdPrefix.Refund);
    const input = { orderId, refundId, pointsRedeemedClawbackPaise: 5_000, refundedLinesTotalPaise: 0 };

    const first = await creditBackOnRefund(input);
    const second = await creditBackOnRefund(input);

    expect(first.creditedPoints).toBeGreaterThan(0);
    expect(second.creditedPoints).toBe(0);
    const rows = await db.select().from(loyaltyTransactions).where(eq(loyaltyTransactions.note, `Refund credit ${refundId}`));
    expect(rows).toHaveLength(1);
  });
});
