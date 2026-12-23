/**
 * Phase 2 controls: post-payout recoveries, early disbursement, holds and adjustments, fee edits.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import {
  adminAccounts,
  auditLog,
  moneyApprovals,
  earlyDisbursementRequests,
  orderItems,
  payoutAdjustments,
  payoutHolds,
  payoutOrders,
  platformConfig,
  postPayoutRecoveries,
  promotions,
  refundDisbursements,
  refunds,
  refundLines,
} from '@/db/schema/index.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { newId, IdPrefix } from '@/shared/ids.js';
import { createIssue } from '@/shared/issues/index.js';
import { rollUpRefundStatus } from '@/shared/refunds/rollup.js';
import { previewCycle, runCycle } from '@/shared/settlement/run-cycle.js';
import {
  auth,
  body,
  captureGatewayPayment,
  closeOrder,
  createMoneyWorld,
  driveToDelivered,
  makeClosedOrder,
  orderRow,
  type MoneyWorld,
} from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

const KINDS = [
  'payout_run',
  'payout_initiate',
  'payout_complete',
  'payout_hold',
  'payout_hold_release',
  'payout_adjustment',
  'early_disbursement',
  'recovery_cancel',
  'dispute_decision',
];
async function setThresholds(value: number | null) {
  for (const k of KINDS) {
    const key = `approval_threshold_paise.${k}`;
    if (value === null) await db.delete(platformConfig).where(eq(platformConfig.key, key));
    else await db.insert(platformConfig).values({ key, value }).onConflictDoUpdate({ target: platformConfig.key, set: { value } });
  }
}
const BIG = 10_000_000_000;

const admin = (world: MoneyWorld, url: string, payload: unknown = {}, method: 'POST' | 'PATCH' = 'POST') =>
  app.inject({ method, url: `/api/v1/admin${url}`, headers: auth(world.adminToken), payload: payload as object });

const actor = (world: MoneyWorld) => ({ type: 'admin' as const, id: world.adminId });

/** Pay the store for everything closed so far; returns the claimed order id. */
async function payNow(world: MoneyWorld) {
  const { payoutId } = await runCycle({
    storeId: world.storeId,
    cutoff: new Date(),
    bankAccountId: world.bankAccountId,
    actor: actor(world),
  });
  return payoutId;
}

/**
 * A succeeded refund on an order. By default it returns the first item (a return refund, which
 * carries a refund line); `goodwill` refunds a plain amount with no line (an issue refund).
 */
async function refundOrder(orderId: string, paise?: number, opts: { goodwill?: boolean } = {}) {
  const [item] = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId)).limit(1);
  const amount = paise ?? item!.lineSubtotalPaise;
  const refundId = newId('rfd');
  await db.insert(refunds).values({ id: refundId, orderId, totalRefundPaise: amount, reason: 'test refund' });
  if (!opts.goodwill) {
    await db.insert(refundLines).values({
      id: newId('rfl'),
      refundId,
      orderItemId: item!.id,
      refundedAmountPaise: amount,
    });
  }
  await db.insert(refundDisbursements).values({
    id: newId('rfdd'),
    refundId,
    destination: 'wallet',
    amountPaise: amount,
    status: 'succeeded',
    settledAt: new Date(),
  });
  return refundId;
}

describe('SET-F5: a refund after the payout is recovered from the next payout', () => {
  it('plans exactly the delta once, however often the refund rolls up, and the next cycle takes it', async () => {
    const world = await createMoneyWorld(app);
    const order = await makeClosedOrder(world);
    const first = await payNow(world);
    const [claim] = await db.select().from(payoutOrders).where(eq(payoutOrders.orderId, order.id));
    expect(claim?.payoutId).toBe(first);

    const refundId = await refundOrder(order.id);
    expect(await rollUpRefundStatus(db, refundId)).toBe('succeeded');
    expect(await rollUpRefundStatus(db, refundId)).toBe('succeeded'); // replay

    const planned = await db.select().from(postPayoutRecoveries).where(eq(postPayoutRecoveries.orderId, order.id));
    expect(planned).toHaveLength(1);
    expect(planned[0]?.status).toBe('planned');
    expect(planned[0]?.plannedDebitPaise).toBeGreaterThan(0);
    // The retailer never gets back more than the payout paid for the order.
    expect(planned[0]!.plannedDebitPaise).toBeLessThanOrEqual(Number(claim!.netPaise));

    // An order closing later is paid net of the recovery.
    await makeClosedOrder(world);
    await new Promise((r) => setTimeout(r, 5));
    const preview = await previewCycle({ storeId: world.storeId, cutoff: new Date() });
    expect(preview.recoveriesPaise).toBe(BigInt(planned[0]!.plannedDebitPaise));
    await payNow(world);
    const [after] = await db.select().from(postPayoutRecoveries).where(eq(postPayoutRecoveries.id, planned[0]!.id));
    expect(after?.status).toBe('debited');
  });

  it('writes nothing when the order was not paid yet: the payout itself sees the refund', async () => {
    const world = await createMoneyWorld(app);
    const order = await makeClosedOrder(world);
    const refundId = await refundOrder(order.id);
    await rollUpRefundStatus(db, refundId);
    expect(await db.select().from(postPayoutRecoveries).where(eq(postPayoutRecoveries.orderId, order.id))).toHaveLength(0);
  });

  it('a waived recovery needs approval + reason, and is not planned again on replay', async () => {
    const world = await createMoneyWorld(app);
    const order = await makeClosedOrder(world);
    await payNow(world);
    const refundId = await refundOrder(order.id);
    await rollUpRefundStatus(db, refundId);
    const [rec] = await db.select().from(postPayoutRecoveries).where(eq(postPayoutRecoveries.orderId, order.id));
    try {
      await setThresholds(null);
      const blocked = await admin(world, `/post-payout-recovery/${rec!.id}/cancel`, { reason: 'goodwill to the retailer' });
      expect(blocked.statusCode).toBe(403);
      await setThresholds(BIG);
      const ok = await admin(world, `/post-payout-recovery/${rec!.id}/cancel`, { reason: 'goodwill to the retailer' });
      expect(ok.statusCode).toBe(200);
      await rollUpRefundStatus(db, refundId);
      const all = await db.select().from(postPayoutRecoveries).where(eq(postPayoutRecoveries.orderId, order.id));
      expect(all.map((r) => r.status)).toEqual(['cancelled']);
      const audits = await db.select().from(auditLog).where(eq(auditLog.resourceId, rec!.id));
      expect(audits.map((a) => a.action)).toContain('recovery.cancel');
    } finally {
      await setThresholds(null);
    }
  });
});

describe('SET-F2: early disbursement pays whole orders within the amount, once', () => {
  it('takes the oldest orders that fit, executes once, and the regular cycle pays the rest', async () => {
    const world = await createMoneyWorld(app);
    const o1 = await makeClosedOrder(world);
    await new Promise((r) => setTimeout(r, 5));
    const o2 = await makeClosedOrder(world);
    await new Promise((r) => setTimeout(r, 5));
    const o3 = await makeClosedOrder(world);
    const preview = await previewCycle({ storeId: world.storeId, cutoff: new Date() });
    const nets = preview.orders.map((o) => BigInt(o.settlement.netPaise));
    expect(nets).toHaveLength(3);
    const ask = Number(nets[0]! + nets[1]!) + 1;

    try {
      await setThresholds(BIG);
      // a request larger than what the store is owed is refused
      const tooMuch = await app.inject({
        method: 'POST',
        url: '/api/v1/retailer/early-disbursement',
        headers: auth(world.retailerToken),
        payload: { amountPaise: Number(preview.netPaise) + 1, reason: 'need cash urgently' },
      });
      expect(tooMuch.statusCode).toBe(422);

      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/retailer/early-disbursement',
        headers: auth(world.retailerToken),
        payload: { amountPaise: ask, reason: 'need cash urgently' },
      });
      expect(created.statusCode, created.body).toBe(200);
      const requestId = body(created).data.id as string;
      const second = await app.inject({
        method: 'POST',
        url: '/api/v1/retailer/early-disbursement',
        headers: auth(world.retailerToken),
        payload: { amountPaise: ask, reason: 'need cash urgently' },
      });
      expect(second.statusCode).toBe(409);

      // cannot execute before approval
      expect((await admin(world, `/early-disbursement-decisions/${requestId}/execute`, { reason: 'approved by ops' })).statusCode).toBe(409);
      expect((await admin(world, `/early-disbursement-decisions/${requestId}/approve`)).statusCode).toBe(200);

      const [a, b] = await Promise.all([
        admin(world, `/early-disbursement-decisions/${requestId}/execute`, { reason: 'approved by ops' }),
        admin(world, `/early-disbursement-decisions/${requestId}/execute`, { reason: 'approved by ops' }),
      ]);
      expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
      const payoutId = body(a.statusCode === 200 ? a : b).data.payoutId as string;

      const [req] = await db.select().from(earlyDisbursementRequests).where(eq(earlyDisbursementRequests.id, requestId));
      expect(req?.status).toBe('executed');
      expect(req?.payoutId).toBe(payoutId);

      const claimed = await db.select().from(payoutOrders).where(eq(payoutOrders.payoutId, payoutId));
      expect(claimed.map((c) => c.orderId).sort()).toEqual([o1.id, o2.id].sort());
      expect(claimed.some((c) => c.orderId === o3.id)).toBe(false);

      // the regular cycle pays only what the early payout left
      await new Promise((r) => setTimeout(r, 5));
      const regular = await payNow(world);
      const rest = await db.select().from(payoutOrders).where(eq(payoutOrders.payoutId, regular));
      expect(rest.map((c) => c.orderId)).toEqual([o3.id]);
    } finally {
      await setThresholds(null);
    }
  });

  it('refuses a payout to an unverified bank account', async () => {
    const world = await createMoneyWorld(app);
    await makeClosedOrder(world);
    const { bankAccounts } = await import('@/db/schema/index.js');
    await db.update(bankAccounts).set({ verifiedAt: null }).where(eq(bankAccounts.id, world.bankAccountId));
    await expect(payNow(world)).rejects.toThrow('Bank account is not verified');
  });
});

describe('holds and adjustments', () => {
  async function disputeFor(world: MoneyWorld) {
    const order = await makeClosedOrder(world);
    const { issueId } = await createIssue({
      storeId: world.storeId,
      kind: 'dispute',
      orderId: order.id,
      openedByActorType: 'consumer',
      openedByActorId: world.consumerId,
      subject: 'not as described',
      description: 'item differs from the listing',
      evidence: [],
    });
    return issueId;
  }

  it('a hold must name a real dispute of the store, and every action is approved + audited', async () => {
    const world = await createMoneyWorld(app);
    const issueId = await disputeFor(world);
    try {
      await setThresholds(BIG);
      const bogus = await admin(world, '/payout-holds', {
        storeId: world.storeId,
        disputeId: 'iss_missing',
        amountPaise: 5000,
        reason: 'freeze for dispute',
      });
      expect(bogus.statusCode).toBe(422);

      const created = await admin(world, '/payout-holds', {
        storeId: world.storeId,
        disputeId: issueId,
        amountPaise: 5000,
        reason: 'freeze for dispute',
      });
      expect(created.statusCode, created.body).toBe(200);
      const holdId = body(created).data.holdId as string;

      await setThresholds(null);
      const blocked = await admin(world, `/payout-holds/${holdId}/release`, { reason: 'dispute resolved' });
      expect(blocked.statusCode).toBe(403);
      await setThresholds(BIG);

      // bind the hold to a payout, then release it: the money comes back as a credit
      const payoutId = await payNow(world);
      const [bound] = await db.select().from(payoutHolds).where(eq(payoutHolds.id, holdId));
      expect(bound?.payoutId).toBe(payoutId);
      const released = await admin(world, `/payout-holds/${holdId}/release`, { reason: 'dispute resolved' });
      expect(released.statusCode, released.body).toBe(200);
      expect(body(released).data.creditAdjustmentId).toBeTruthy();
      const [credit] = await db
        .select()
        .from(payoutAdjustments)
        .where(eq(payoutAdjustments.id, body(released).data.creditAdjustmentId));
      expect(credit?.direction).toBe('credit');
      expect(credit?.amountPaise).toBe(5000n);

      const again = await admin(world, `/payout-holds/${holdId}/release`, { reason: 'dispute resolved' });
      expect(again.statusCode).toBe(409);
      const audits = await db.select().from(auditLog).where(eq(auditLog.resourceId, holdId));
      expect(audits.map((a) => a.action).sort()).toEqual(['payout_hold.create', 'payout_hold.release']);
    } finally {
      await setThresholds(null);
    }
  });

  it('a zero or negative amount is refused by the database as well as the API', async () => {
    const world = await createMoneyWorld(app);
    await expect(
      db.insert(payoutAdjustments).values({
        id: newId('adj'),
        storeId: world.storeId,
        direction: 'credit',
        kind: 'manual',
        amountPaise: 0n,
        reason: 'zero',
      }),
    ).rejects.toThrow();
    await setThresholds(BIG);
    try {
      const r = await admin(world, '/payout-adjustments', {
        storeId: world.storeId,
        direction: 'debit',
        amountPaise: 0,
        reason: 'zero adjustment',
      });
      expect(r.statusCode).toBe(422);
      const ok = await admin(world, '/payout-adjustments', {
        storeId: world.storeId,
        direction: 'debit',
        amountPaise: 1500,
        reason: 'packaging damage',
      });
      expect(ok.statusCode).toBe(200);
      const [a] = await db.select().from(auditLog).where(eq(auditLog.resourceId, body(ok).data.adjustmentId));
      expect(a?.action).toBe('payout_adjustment.create');
    } finally {
      await setThresholds(null);
    }
  });

  it('deciding a dispute against the store charges it and releases its holds in one transaction', async () => {
    const world = await createMoneyWorld(app);
    const issueId = await disputeFor(world);
    try {
      await setThresholds(BIG);
      await admin(world, '/payout-holds', {
        storeId: world.storeId,
        disputeId: issueId,
        amountPaise: 4000,
        reason: 'freeze for dispute',
      });
      const decided = await admin(world, `/issues/${issueId}/decide`, {
        decision: 'refund',
        decisionNote: 'item was not as described',
        adjustmentPaise: 4000,
      });
      expect(decided.statusCode, decided.body).toBe(200);
      const adj = await db.select().from(payoutAdjustments).where(eq(payoutAdjustments.sourceIssueId, issueId));
      expect(adj).toHaveLength(1);
      expect(adj[0]?.kind).toBe('dispute_liability');
      const holds = await db.select().from(payoutHolds).where(and(eq(payoutHolds.disputeId, issueId)));
      expect(holds.every((h) => h.status === 'released')).toBe(true);

      const twice = await admin(world, `/issues/${issueId}/decide`, {
        decision: 'refund',
        decisionNote: 'item was not as described',
        adjustmentPaise: 4000,
      });
      expect(twice.statusCode).toBe(409);
      expect(await db.select().from(payoutAdjustments).where(eq(payoutAdjustments.sourceIssueId, issueId))).toHaveLength(1);
    } finally {
      await setThresholds(null);
    }
  });
});

describe('fee and TCS edits', () => {
  it('always need a second admin and leave an audit row', async () => {
    const world = await createMoneyWorld(app);
    try {
      await setThresholds(BIG);
      const res = await admin(world, '/fees', { tcsRateBp: 100, tcsEffectiveFrom: '2091-01-01T00:00:00.000Z', reason: 'statutory change' }, 'PATCH');
      expect(res.statusCode).toBe(403); // even below any threshold, a rate change needs approval
    } finally {
      await setThresholds(null);
    }
  });
});

describe('promotion funding: only platform-funded discounts are reimbursed', () => {
  async function closedOrderWithCoupon(fundedBy: 'retailer' | 'platform') {
    const world = await createMoneyWorld(app);
    const code = `FUND${fundedBy.toUpperCase()}${Date.now()}`;
    await db.insert(promotions).values({
      id: newId('prm'),
      name: code,
      mechanism: 'coupon',
      discountType: 'flat_amount',
      issuerType: 'admin',
      fundedBy,
      appliedTo: 'coupon',
      config: { amountPaise: 5000 },
      status: 'active',
      validFrom: new Date(Date.now() - 86_400_000),
      validUntil: new Date(Date.now() + 86_400_000),
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/consumer/checkout',
      headers: auth(world.consumerToken),
      payload: {
        storeId: world.storeId,
        items: [{ variantId: world.variantId, qty: 1 }],
        deliveryMethod: 'standard',
        paymentMethod: 'upi',
        addressId: world.addressId,
        couponCode: code,
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    const orderId = body(res).data.orderId as string;
    await captureGatewayPayment(orderId);
    await driveToDelivered(world, orderId);
    await closeOrder(orderId);
    const preview = await previewCycle({ storeId: world.storeId, cutoff: new Date() });
    return { order: await orderRow(orderId), line: preview.orders[0]!.settlement };
  }

  it('a platform-funded coupon is reimbursed; a retailer-funded one stays the retailer cost', async () => {
    const platform = await closedOrderWithCoupon('platform');
    expect(platform.order.couponPaise).toBe(5000);
    expect(platform.order.retailerFundedDiscountPaise).toBe(0);
    // ClosetX reimburses its coupon plus (default 'platform' mode) the GST it pays on it.
    expect(platform.line.reimbursementPaise).toBe(5000 + platform.order.gstTopUpPaise);
    expect(platform.order.gstTopUpPaise).toBeGreaterThan(0);

    const retailer = await closedOrderWithCoupon('retailer');
    expect(retailer.order.couponPaise).toBe(5000);
    expect(retailer.order.retailerFundedDiscountPaise).toBe(5000);
    expect(retailer.line.reimbursementPaise).toBe(0);
    expect(retailer.order.moneyRulesVersion).toBe(3);
  });

  it('a retailer-issued promotion cannot be platform-funded', async () => {
    const world = await createMoneyWorld(app);
    await expect(
      db.insert(promotions).values({
        id: newId('prm'),
        storeId: world.storeId,
        name: `BAD${Date.now()}`,
        mechanism: 'coupon',
        discountType: 'flat_amount',
        issuerType: 'retailer',
        fundedBy: 'platform',
        appliedTo: 'coupon',
        config: { amountPaise: 100 },
        status: 'draft',
        validFrom: new Date(),
        validUntil: new Date(Date.now() + 86_400_000),
      }),
    ).rejects.toThrow();
  });
});

describe('voiding or retrying a payout gives back everything it claimed', () => {
  it('a voided payout releases its orders, holds, adjustments and recoveries; a re-run pays them again', async () => {
    const world = await createMoneyWorld(app);
    // order 1 paid, then refunded after payment => a planned recovery
    const first = await makeClosedOrder(world);
    await payNow(world);
    const refundId = await refundOrder(first.id, 3000, { goodwill: true });
    await rollUpRefundStatus(db, refundId);
    // order 2 closes; a manual debit adjustment and a dispute hold also wait for the next run
    const second = await makeClosedOrder(world);
    await setThresholds(BIG);
    try {
      const adj = await admin(world, '/payout-adjustments', {
        storeId: world.storeId,
        direction: 'debit',
        amountPaise: 700,
        reason: 'packaging damage',
      });
      expect(adj.statusCode, adj.body).toBe(200);
      const issue = await createIssue({
        storeId: world.storeId,
        kind: 'dispute',
        orderId: second.id,
        openedByActorType: 'consumer',
        openedByActorId: world.consumerId,
        subject: 'not as described',
        description: 'item differs',
        evidence: [],
      });
      const hold = await admin(world, '/payout-holds', {
        storeId: world.storeId,
        disputeId: issue.issueId,
        amountPaise: 900,
        reason: 'freeze for dispute',
      });
      expect(hold.statusCode, hold.body).toBe(200);

      const payoutId = await payNow(world);
      const claimedBefore = await db.select().from(payoutOrders).where(eq(payoutOrders.payoutId, payoutId));
      expect(claimedBefore.map((c) => c.orderId)).toEqual([second.id]);
      const [recBound] = await db.select().from(postPayoutRecoveries).where(eq(postPayoutRecoveries.orderId, first.id));
      expect(recBound?.status).toBe('debited');
      expect(recBound?.payoutCycleId).toBe(payoutId);

      const cancelled = await admin(world, `/payouts/${payoutId}/cancel`, { reason: 'wrong bank account chosen' });
      expect(cancelled.statusCode, cancelled.body).toBe(200);

      expect(await db.select().from(payoutOrders).where(eq(payoutOrders.payoutId, payoutId))).toHaveLength(0);
      const holds = await db.select().from(payoutHolds).where(eq(payoutHolds.storeId, world.storeId));
      expect(holds.every((h) => h.payoutId === null && h.status === 'active')).toBe(true);
      const adjs = await db.select().from(payoutAdjustments).where(eq(payoutAdjustments.storeId, world.storeId));
      expect(adjs.every((a) => a.payoutId === null)).toBe(true);
      const [recFree] = await db.select().from(postPayoutRecoveries).where(eq(postPayoutRecoveries.orderId, first.id));
      expect(recFree?.status).toBe('planned');
      expect(recFree?.payoutCycleId).toBeNull();

      // Nothing was lost or duplicated: the next run claims exactly the same things once.
      await new Promise((r) => setTimeout(r, 5));
      const again = await payNow(world);
      const claimedAgain = await db.select().from(payoutOrders).where(eq(payoutOrders.payoutId, again));
      expect(claimedAgain.map((c) => c.orderId)).toEqual([second.id]);
      const [recAgain] = await db.select().from(postPayoutRecoveries).where(eq(postPayoutRecoveries.orderId, first.id));
      expect(recAgain?.payoutCycleId).toBe(again);
    } finally {
      await setThresholds(null);
    }
  });

  it('a retried payout takes over every claim of the failed one', async () => {
    const world = await createMoneyWorld(app);
    const order = await makeClosedOrder(world);
    await setThresholds(BIG);
    try {
      const issue = await createIssue({
        storeId: world.storeId,
        kind: 'dispute',
        orderId: order.id,
        openedByActorType: 'consumer',
        openedByActorId: world.consumerId,
        subject: 'not as described',
        description: 'item differs',
        evidence: [],
      });
      await admin(world, '/payout-holds', {
        storeId: world.storeId,
        disputeId: issue.issueId,
        amountPaise: 500,
        reason: 'freeze for dispute',
      });
      const failedId = await payNow(world);
      expect((await admin(world, `/payouts/${failedId}/initiate`, { reason: 'wire it now' })).statusCode).toBe(200);
      expect((await admin(world, `/payouts/${failedId}/mark-failed`, { reason: 'bank rejected the account', approvalId: undefined })).statusCode).toBe(200);
      const retry = await admin(world, `/payouts/${failedId}/retry`, { reason: 'account corrected' });
      expect(retry.statusCode, retry.body).toBe(200);
      const newId_ = body(retry).data.newPayoutId as string;

      const owner = async (table: typeof payoutOrders | typeof payoutHolds) =>
        (await db.select().from(table).where(eq(table.storeId, world.storeId))).map((r) => r.payoutId);
      expect(await owner(payoutOrders)).toEqual([newId_]);
      expect(await owner(payoutHolds)).toEqual([newId_]);
      // the superseded original can neither be retried again nor cancelled
      expect((await admin(world, `/payouts/${failedId}/retry`, { reason: 'again please now' })).statusCode).toBe(409);
      expect((await admin(world, `/payouts/${failedId}/cancel`, { reason: 'cancel the original' })).statusCode).toBe(409);
    } finally {
      await setThresholds(null);
    }
  });

  it('a payout that settled on paper (net 0) cannot be voided', async () => {
    const world = await createMoneyWorld(app);
    await makeClosedOrder(world);
    // a debit larger than the order pays 0 and carries the shortfall: completed, nothing to void
    await db.insert(payoutAdjustments).values({
      id: newId('adj'),
      storeId: world.storeId,
      direction: 'debit',
      kind: 'manual',
      amountPaise: 90_000_000n,
      reason: 'large recovery',
    });
    const payoutId = await payNow(world);
    await setThresholds(BIG);
    try {
      const res = await admin(world, `/payouts/${payoutId}/cancel`, { reason: 'try to void it' });
      expect(res.statusCode).toBe(409);
    } finally {
      await setThresholds(null);
    }
  });
});

describe('recoveries under concurrency', () => {
  it('two roll-ups of one refund plan a single recovery; a second refund is recovered on its own', async () => {
    const world = await createMoneyWorld(app, { stock: 10 });
    const order = await makeClosedOrder(world, { qty: 2 });
    await payNow(world);
    const refundA = await refundOrder(order.id, 1000, { goodwill: true });
    await Promise.all([rollUpRefundStatus(db, refundA), rollUpRefundStatus(db, refundA), rollUpRefundStatus(db, refundA)]);
    expect(await db.select().from(postPayoutRecoveries).where(eq(postPayoutRecoveries.refundId, refundA))).toHaveLength(1);

    const refundB = await refundOrder(order.id, 2000, { goodwill: true });
    await rollUpRefundStatus(db, refundB);
    const all = await db.select().from(postPayoutRecoveries).where(eq(postPayoutRecoveries.orderId, order.id));
    expect(all).toHaveLength(2);
    const [claim] = await db.select().from(payoutOrders).where(eq(payoutOrders.orderId, order.id));
    // the retailer is never charged more than the payout paid for this order
    expect(all.reduce((a, r) => a + r.plannedDebitPaise, 0)).toBeLessThanOrEqual(Number(claim!.netPaise));
  });
});

describe('a second admin approval, end to end', () => {
  async function secondAdmin() {
    const id = newId(IdPrefix.Admin);
    await db.insert(adminAccounts).values({
      id,
      email: `checker+${id}@test.local`,
      passwordHash: 'x'.repeat(20),
      subRole: 'super_admin',
    });
    return signAccessToken({ sub: id, kind: 'admin', subRole: 'super_admin' });
  }
  const as = (token: string, url: string, payload: unknown = {}, method: 'POST' | 'PATCH' = 'POST') =>
    app.inject({ method, url: `/api/v1/admin${url}`, headers: auth(token), payload: payload as object });

  it('above the threshold the action opens a request, a different admin approves it, and it works exactly once', async () => {
    const world = await createMoneyWorld(app);
    const checker = await secondAdmin();
    const order = await makeClosedOrder(world);
    const issue = await createIssue({
      storeId: world.storeId,
      kind: 'dispute',
      orderId: order.id,
      openedByActorType: 'consumer',
      openedByActorId: world.consumerId,
      subject: 'not as described',
      description: 'item differs',
      evidence: [],
    });
    await setThresholds(1000); // 5000 is above it
    try {
      const payload = { storeId: world.storeId, disputeId: issue.issueId, amountPaise: 5000, reason: 'freeze for dispute' };
      const first = await as(world.adminToken, '/payout-holds', payload);
      expect(first.statusCode).toBe(403);
      const approvalId = body(first).error.details.approvalId as string;
      expect(approvalId).toBeTruthy();

      // the requester cannot approve their own request
      expect((await as(world.adminToken, `/money-approvals/${approvalId}/approve`)).statusCode).toBe(403);
      // an unapproved id does not unlock the action
      expect((await as(world.adminToken, '/payout-holds', { ...payload, approvalId })).statusCode).toBe(409);

      expect((await as(checker, `/money-approvals/${approvalId}/approve`)).statusCode).toBe(200);
      // a different amount is not what was approved
      expect((await as(world.adminToken, '/payout-holds', { ...payload, amountPaise: 6000, approvalId })).statusCode).toBe(409);
      const done = await as(world.adminToken, '/payout-holds', { ...payload, approvalId });
      expect(done.statusCode, done.body).toBe(200);
      const [consumed] = await db.select().from(moneyApprovals).where(eq(moneyApprovals.id, approvalId));
      expect(consumed?.status).toBe('consumed');
      // single use
      expect((await as(world.adminToken, '/payout-holds', { ...payload, approvalId })).statusCode).toBe(409);
      expect(await db.select().from(payoutHolds).where(eq(payoutHolds.storeId, world.storeId))).toHaveLength(1);
    } finally {
      await setThresholds(null);
    }
  });

  it('a fee change always goes through a second admin, whatever the threshold', async () => {
    const world = await createMoneyWorld(app);
    const checker = await secondAdmin();
    // Starts far in the future, so it schedules a rate without touching any order placed in this run.
    const startsAt = new Date(Date.UTC(2090, 0, 1, 0, 0, Math.floor(Math.random() * 3000))).toISOString();
    const change = {
      tcsRateBp: 100,
      tcsEffectiveFrom: startsAt,
      tds: { rateBp: 10, noPanRateBp: 500, thresholdPaise: 50_000_000, base: 'gross', effectiveFrom: startsAt },
    };
    try {
      await setThresholds(BIG);
      const first = await as(world.adminToken, '/fees', change, 'PATCH');
      expect(first.statusCode).toBe(403);
      const approvalId = body(first).error.details.approvalId as string;
      expect((await as(checker, `/money-approvals/${approvalId}/approve`)).statusCode).toBe(200);
      const done = await as(world.adminToken, '/fees', { ...change, approvalId }, 'PATCH');
      expect(done.statusCode, done.body).toBe(200);
      const audits = await db.select().from(auditLog).where(eq(auditLog.action, 'fees.update'));
      expect(audits.length).toBeGreaterThan(0);
    } finally {
      await setThresholds(null);
    }
  });
});
