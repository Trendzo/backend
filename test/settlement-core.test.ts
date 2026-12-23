/**
 * Settlement core (audit SET-F1, SET-F3, SET-F4 + the per-order formula).
 *
 * Unit tests pin the formula in `computeOrderSettlement`; integration tests prove the payout
 * claims each closed order exactly once, however the runs overlap or race.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import {
  customerIssues,
  orderTransitions,
  orders,
  payoutAdjustments,
  payoutOrders,
  payouts,
  platformConfig,
} from '@/db/schema/index.js';
import {
  computeOrderSettlement,
  type SettlementOrder,
} from '@/shared/settlement/order-settlement.js';
import { computeCycleAggregate } from '@/shared/settlement/payout-math.js';
import { findStuckDeliveredOrders, sweepAutoCloseDelivered } from '@/shared/orders/lifecycle-sweeps.js';
import { runCycle } from '@/shared/settlement/run-cycle.js';
import { retryPayout, transitionPayout } from '@/shared/settlement/transition-payout.js';
import {
  createMoneyWorld,
  driveToDelivered,
  makeClosedOrder,
  placeOrder,
  raceAll,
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

const RULES = { commissionGstRateBp: 1800 };

function order(over: Partial<SettlementOrder> = {}): SettlementOrder {
  // 2 lines of ₹500 + ₹100 discount (platform promo) + 12% GST on the post-discount base.
  return {
    itemsSubtotalPaise: 100_000,
    retailerPromoPaise: 0,
    platformPromoPaise: 10_000,
    couponPaise: 0,
    pointsRedeemedPaise: 0,
    taxPaise: 10_800,
    deliveryFeePaise: 4_900,
    handlingFeePaise: 1_000,
    convenienceFeePaise: 500,
    grandTotalPaise: 100_000 - 10_000 + 10_800 + 6_400,
    moneyRulesVersion: 1,
    retailerFundedDiscountPaise: 0,
    platformFeeBpSnap: 1_000,
    platformFeeOverridePaise: 0,
    tcsRateBpSnap: 100,
    storeCashHeldPaise: 0,
    nonReturnRefundsPaise: 0,
    lines: [
      { lineSubtotalPaise: 50_000, discountAllocPaise: 5_000, gstAllocPaise: 5_400, sold: true },
      { lineSubtotalPaise: 50_000, discountAllocPaise: 5_000, gstAllocPaise: 5_400, sold: true },
    ],
    ...over,
  };
}

describe('computeOrderSettlement', () => {
  it('pays items + GST, keeps the fees, reimburses every discount under rules 1', () => {
    const s = computeOrderSettlement(order(), RULES);
    expect(s.feesWithheldPaise).toBe(6_400);
    expect(s.reimbursementPaise).toBe(10_000);
    expect(s.commissionPaise).toBe(10_000); // 10% of the pre-discount subtotal
    expect(s.commissionTaxPaise).toBe(1_800);
    expect(s.tcsPaise).toBe(900); // 1% of the post-discount taxable value (90,000)
    // items 100,000 + GST 10,800 − commission 10,000 − its GST 1,800 − TCS 900
    expect(s.netPaise).toBe(98_100);
  });

  it('a retailer-funded discount is not reimbursed and lowers the commission base', () => {
    const s = computeOrderSettlement(
      order({ moneyRulesVersion: 2, retailerFundedDiscountPaise: 10_000 }),
      RULES,
    );
    expect(s.reimbursementPaise).toBe(0);
    expect(s.commissionPaise).toBe(9_000); // (100,000 − 10,000) × 10%
    // items 100,000 − retailer discount 10,000 + GST 10,800 − 9,000 − 1,620 − 900
    expect(s.netPaise).toBe(100_000 - 10_000 + 10_800 - 9_000 - 1_620 - 900);
  });

  it('rules 1 ignore the funding snapshot (grandfathering is one condition)', () => {
    const grandfathered = computeOrderSettlement(
      order({ moneyRulesVersion: 1, retailerFundedDiscountPaise: 10_000 }),
      RULES,
    );
    expect(grandfathered).toEqual(computeOrderSettlement(order(), RULES));
  });

  it('a partial return removes that line from revenue, commission, TCS and reimbursement', () => {
    const lines = order().lines.map((l, i) => ({ ...l, sold: i === 0 }));
    const s = computeOrderSettlement(order({ lines }), RULES);
    expect(s.returnedItemsPaise).toBe(50_000 - 5_000 + 5_400);
    expect(s.reimbursementPaise).toBe(5_000);
    expect(s.commissionPaise).toBe(5_000);
    expect(s.tcsPaise).toBe(450);
    expect(s.commissionTaxPaise).toBe(900);
    // gross 107,200 − fees 6,400 − returned 50,400 + reimb 5,000 − commission 5,000 − 900 − tcs 450
    expect(s.netPaise).toBe(49_050);
  });

  it('cash the store collected is netted, and can drive the order negative', () => {
    const s = computeOrderSettlement(order({ storeCashHeldPaise: 106_400 }), RULES);
    expect(s.storeCashHeldPaise).toBe(106_400);
    expect(s.netPaise).toBe(98_100 - 106_400);
    expect(s.netPaise).toBeLessThan(0);
  });

  it('non-return refunds come off, and an admin override replaces the percentage', () => {
    const s = computeOrderSettlement(
      order({ nonReturnRefundsPaise: 2_000, platformFeeOverridePaise: 4_000 }),
      RULES,
    );
    expect(s.commissionPaise).toBe(4_000);
    expect(s.refundsPaise).toBe(2_000);
    expect(s.netPaise).toBe(100_000 + 10_800 - 4_000 - 720 - 900 - 2_000);
  });

  it('every output is an integer and the identity net = components always holds', () => {
    for (let n = 1; n <= 200; n += 1) {
      const sub = 1_000 + ((n * 7919) % 90_000);
      const disc = (n * 131) % Math.floor(sub / 2);
      const half = Math.floor(sub / 2);
      const o = order({
        itemsSubtotalPaise: sub,
        platformPromoPaise: disc,
        retailerPromoPaise: 0,
        taxPaise: Math.floor(((sub - disc) * 12) / 100),
        moneyRulesVersion: n % 2 === 0 ? 2 : 1,
        retailerFundedDiscountPaise: n % 2 === 0 ? Math.floor(disc / 3) : 0,
        platformFeeBpSnap: 800 + (n % 5) * 100,
        grandTotalPaise: sub - disc + Math.floor(((sub - disc) * 12) / 100) + 6_400,
        lines: [
          { lineSubtotalPaise: half, discountAllocPaise: Math.floor(disc / 2), gstAllocPaise: 10, sold: n % 3 !== 0 },
          { lineSubtotalPaise: sub - half, discountAllocPaise: disc - Math.floor(disc / 2), gstAllocPaise: 10, sold: true },
        ],
      });
      const s = computeOrderSettlement(o, RULES);
      for (const v of Object.values(s)) expect(Number.isInteger(v)).toBe(true);
      expect(s.netPaise).toBe(
        s.grossPaise - s.feesWithheldPaise - s.returnedItemsPaise + s.reimbursementPaise -
          s.storeCashHeldPaise - s.commissionPaise - s.commissionTaxPaise - s.tcsPaise - s.refundsPaise,
      );
      expect(s.commissionPaise).toBeGreaterThanOrEqual(0);
      expect(s.reimbursementPaise).toBeGreaterThanOrEqual(0);
    }
  });
});

const actor = (world: MoneyWorld) => ({ type: 'admin' as const, id: world.adminId });
const runFor = (world: MoneyWorld, cutoff = new Date()) =>
  runCycle({ storeId: world.storeId, cutoff, bankAccountId: world.bankAccountId, actor: actor(world) });

async function claimedBy(orderId: string) {
  const [row] = await db.select().from(payoutOrders).where(eq(payoutOrders.orderId, orderId));
  return row;
}

describe('SET-F1: closed orders are paid, delivered ones are not yet', () => {
  it('pays the closed order and leaves the order still inside its return window', async () => {
    const world = await createMoneyWorld(app);
    const { orderId: stillDelivered } = await placeOrder(world, {});
    await driveToDelivered(world, stillDelivered);
    const closed = (await makeClosedOrder(world)).id;

    const result = await runFor(world);

    expect(result.aggregate.includedOrderIds).toEqual([closed]);
    expect((await claimedBy(closed))?.payoutId).toBe(result.payoutId);
    expect(await claimedBy(stillDelivered)).toBeUndefined();
    const [p] = await db.select().from(payouts).where(eq(payouts.id, result.payoutId));
    expect(p?.calcVersion).toBe(2);
    expect(p?.netPaise).toBe(result.aggregate.netPaise);
    expect(p?.netPaise).toBeGreaterThan(0n);
    expect(p?.feesWithheldPaise).toBeGreaterThan(0n); // the platform kept its fees
  });

  it('the payout equals the sum of its order rows', async () => {
    const world = await createMoneyWorld(app);
    await makeClosedOrder(world);
    await makeClosedOrder(world);
    const result = await runFor(world);
    const rows = await db.select().from(payoutOrders).where(eq(payoutOrders.payoutId, result.payoutId));
    expect(rows).toHaveLength(2);
    const [p] = await db.select().from(payouts).where(eq(payouts.id, result.payoutId));
    expect(rows.reduce((a, r) => a + r.netPaise, 0n)).toBe(p?.netPaise);
    expect(rows.reduce((a, r) => a + r.commissionPaise, 0n)).toBe(p?.commissionPaise);
  });

  it('an order delivered before the cut-over is never paid automatically', async () => {
    const world = await createMoneyWorld(app);
    const closed = (await makeClosedOrder(world)).id;
    await db
      .update(platformConfig)
      .set({ value: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(platformConfig.key, 'settlement_cutover_at'));
    try {
      await expect(runFor(world)).rejects.toMatchObject({ httpStatus: 409 });
      expect(await claimedBy(closed)).toBeUndefined();
    } finally {
      await db
        .update(platformConfig)
        .set({ value: '2000-01-01T00:00:00.000Z' })
        .where(eq(platformConfig.key, 'settlement_cutover_at'));
    }
  });
});

describe('SET-F3: an order is paid once', () => {
  it('a later run with a later cut-off finds nothing left to pay', async () => {
    const world = await createMoneyWorld(app);
    await makeClosedOrder(world);
    const first = await runFor(world, new Date());
    await new Promise((r) => setTimeout(r, 5));
    await expect(runFor(world, new Date())).rejects.toMatchObject({ httpStatus: 409 });
    const rows = await db.select().from(payouts).where(eq(payouts.storeId, world.storeId));
    expect(rows.map((r) => r.id)).toEqual([first.payoutId]);
  });

  it('re-running the same cut-off returns the same payout', async () => {
    const world = await createMoneyWorld(app);
    await makeClosedOrder(world);
    const cutoff = new Date();
    const first = await runFor(world, cutoff);
    const again = await runFor(world, cutoff);
    expect(again.alreadyExisted).toBe(true);
    expect(again.payoutId).toBe(first.payoutId);
  });

  it('concurrent runs with different cut-offs pay the order exactly once', async () => {
    const world = await createMoneyWorld(app);
    const closed = (await makeClosedOrder(world)).id;
    const base = Date.now();
    const { fulfilled, rejected } = await raceAll(6, (i) => runFor(world, new Date(base - 5 + i)));
    expect(fulfilled.filter((r) => !r.alreadyExisted)).toHaveLength(1);
    expect(rejected.length).toBe(5);
    const rows = await db.select().from(payoutOrders).where(eq(payoutOrders.orderId, closed));
    expect(rows).toHaveLength(1);
    expect(await db.select().from(payouts).where(eq(payouts.storeId, world.storeId))).toHaveLength(1);
  });

  it('rejects a future cut-off and a bank account that belongs to another store', async () => {
    const world = await createMoneyWorld(app);
    const other = await createMoneyWorld(app);
    await makeClosedOrder(world);
    await expect(runFor(world, new Date(Date.now() + 3_600_000))).rejects.toMatchObject({ httpStatus: 422 });
    await expect(
      runCycle({
        storeId: world.storeId,
        cutoff: new Date(),
        bankAccountId: other.bankAccountId,
        actor: actor(world),
      }),
    ).rejects.toMatchObject({ httpStatus: 422 });
  });
});

describe('payout state machine (SET-F4)', () => {
  it('retry supersedes the failed payout, moves every claim, and can happen once', async () => {
    const world = await createMoneyWorld(app);
    const closed = (await makeClosedOrder(world)).id;
    const { payoutId } = await runFor(world);
    await transitionPayout({ payoutId, toStatus: 'processing', actor: actor(world) });
    await transitionPayout({ payoutId, toStatus: 'failed', failureReason: 'bank down', actor: actor(world) });

    const { fulfilled, rejected } = await raceAll(4, () => retryPayout({ payoutId, actor: actor(world) }));
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(3);
    const { newPayoutId } = fulfilled[0]!;

    const [original] = await db.select().from(payouts).where(eq(payouts.id, payoutId));
    const [retry] = await db.select().from(payouts).where(eq(payouts.id, newPayoutId));
    expect(original?.status).toBe('superseded');
    expect(retry?.status).toBe('pending');
    expect(retry?.netPaise).toBe(original?.netPaise);
    expect(retry?.previousPayoutId).toBe(payoutId);
    expect((await claimedBy(closed))?.payoutId).toBe(newPayoutId);
  });

  it('only the documented moves are allowed, each once', async () => {
    const world = await createMoneyWorld(app);
    await makeClosedOrder(world);
    const { payoutId } = await runFor(world);
    await expect(
      transitionPayout({ payoutId, toStatus: 'completed', bankConfirmationRef: 'UTR123456789', actor: actor(world) }),
    ).rejects.toMatchObject({ httpStatus: 409 });
    const { fulfilled } = await raceAll(5, () =>
      transitionPayout({ payoutId, toStatus: 'processing', actor: actor(world) }),
    );
    expect(fulfilled).toHaveLength(1);
  });

  it('voiding a pending payout frees its orders for the next run', async () => {
    const world = await createMoneyWorld(app);
    const closed = (await makeClosedOrder(world)).id;
    const { payoutId } = await runFor(world);
    await transitionPayout({ payoutId, toStatus: 'cancelled', actor: actor(world), reason: 'wrong account' });
    expect(await claimedBy(closed)).toBeUndefined();
    const again = await runFor(world, new Date());
    expect(again.aggregate.includedOrderIds).toEqual([closed]);
  });
});

describe('a negative cycle is carried forward, not lost', () => {
  it('pays nothing, records the shortfall, and deducts it from the next cycle', async () => {
    const world = await createMoneyWorld(app);
    await makeClosedOrder(world);
    const preview = await computeCycleAggregate(db, { storeId: world.storeId, cutoff: new Date() });
    const debit = preview.netPaise + 5_000n;
    await db.insert(payoutAdjustments).values({
      id: `adj_${Math.random().toString(36).slice(2)}`,
      storeId: world.storeId,
      direction: 'debit',
      kind: 'manual',
      amountPaise: debit,
      reason: 'test penalty',
    });

    const first = await runFor(world);
    const [p1] = await db.select().from(payouts).where(eq(payouts.id, first.payoutId));
    expect(p1?.netPaise).toBe(0n);
    expect(p1?.carriedForwardPaise).toBe(5_000n);
    expect(p1?.status).toBe('completed'); // nothing to wire

    const carry = await db
      .select()
      .from(payoutAdjustments)
      .where(and(eq(payoutAdjustments.storeId, world.storeId), eq(payoutAdjustments.kind, 'carry_forward')));
    expect(carry).toHaveLength(1);
    expect(carry[0]?.amountPaise).toBe(5_000n);
    expect(carry[0]?.payoutId).toBeNull();

    await new Promise((r) => setTimeout(r, 5));
    const second = await makeClosedOrder(world);
    const next = await runFor(world);
    const [p2] = await db.select().from(payouts).where(eq(payouts.id, next.payoutId));
    expect(p2?.carriedInPaise).toBe(5_000n);
    const rows = await db.select().from(payoutOrders).where(eq(payoutOrders.payoutId, next.payoutId));
    expect(rows.map((r) => r.orderId)).toEqual([second.id]);
    expect(p2?.netPaise).toBe(rows[0]!.netPaise - 5_000n);
    void orders;
  });
});

describe('an order that cannot close is chased, then paid once it does (2.1)', () => {
  it('stays delivered while an issue is open, is flagged once as stuck, closes when decided', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    await driveToDelivered(world, orderId);
    const longAgo = new Date(Date.now() - 20 * 86_400_000);
    await db.update(orders).set({ deliveredAt: longAgo }).where(eq(orders.id, orderId));
    await db.insert(customerIssues).values({
      id: `iss_${Math.random().toString(36).slice(2)}`,
      kind: 'complaint',
      storeId: world.storeId,
      orderId,
      openedByActorType: 'consumer',
      openedByActorId: world.consumerId,
      subject: 'Not as described',
      description: 'blocks close',
    });

    await sweepAutoCloseDelivered(db);
    let [row] = await db.select().from(orders).where(eq(orders.id, orderId));
    expect(row?.status).toBe('delivered');
    expect((await findStuckDeliveredOrders(db)).map((o) => o.id)).toContain(orderId);
    const firstStamp = row?.closeAlertNotifiedAt;
    expect(firstStamp).toBeTruthy();
    await sweepAutoCloseDelivered(db);
    [row] = await db.select().from(orders).where(eq(orders.id, orderId));
    expect(row?.closeAlertNotifiedAt?.getTime()).toBe(firstStamp?.getTime()); // alerted once only

    await db.update(customerIssues).set({ status: 'decided', decision: 'no_refund', decidedAt: new Date(), decidedByAdminId: world.adminId })
      .where(eq(customerIssues.orderId, orderId));
    await db.update(orderTransitions).set({ at: longAgo }).where(eq(orderTransitions.orderId, orderId));
    await sweepAutoCloseDelivered(db);
    [row] = await db.select().from(orders).where(eq(orders.id, orderId));
    expect(row?.status).toBe('closed');
    const paid = await runFor(world);
    expect(paid.aggregate.includedOrderIds).toEqual([orderId]);
  });

  it("another order's open issue does not hold this order open", async () => {
    const world = await createMoneyWorld(app);
    const other = await makeClosedOrder(world);
    const { orderId } = await placeOrder(world, {});
    await driveToDelivered(world, orderId);
    await db.insert(customerIssues).values({
      id: `iss_${Math.random().toString(36).slice(2)}`,
      kind: 'complaint',
      storeId: world.storeId,
      orderId: other.id,
      openedByActorType: 'consumer',
      openedByActorId: world.consumerId,
      subject: 'x',
      description: 'unrelated',
    });
    await db.update(orders).set({ deliveredAt: new Date(Date.now() - 20 * 86_400_000) }).where(eq(orders.id, orderId));
    await sweepAutoCloseDelivered(db);
    const [row] = await db.select().from(orders).where(eq(orders.id, orderId));
    expect(row?.status).toBe('closed');
  });
});
