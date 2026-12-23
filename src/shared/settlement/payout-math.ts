/**
 * §18 — payout cycle aggregation.
 *
 * A cycle pays every payable order the store has up to a cut-off (see `findPayableOrderIds`)
 * and then applies the store-level items that are not tied to one order: active dispute holds,
 * unattached adjustments, planned post-payout recoveries and any shortfall carried in from an
 * earlier negative cycle. The per-order maths lives in `order-settlement.ts` only.
 *
 * `previewCycle` and `runCycle` both call this, so the preview is the payout.
 */
import { and, eq, isNull, lte } from 'drizzle-orm';
import {
  payoutAdjustments,
  payoutHolds,
  postPayoutRecoveries,
} from '@/db/schema/index.js';
import type { Executor } from '@/shared/db/executor.js';
import {
  findAwaitingCloseOrderIds,
  findPayableOrderIds,
  loadSettlementOrders,
  readSettlementCutover,
  readSettlementRules,
} from './load.js';
import {
  computeOrderSettlement,
  sumSettlements,
  type OrderSettlement,
  type SettlementTotals,
} from './order-settlement.js';
import { loadTdsDecider } from './tds.js';

export type CycleOrderLine = { orderId: string; settlement: OrderSettlement; tdsBase: 'taxable' | 'gross' | null };

export type CycleAggregate = {
  grossPaise: bigint;
  feesWithheldPaise: bigint;
  returnedItemsPaise: bigint;
  /** Platform-funded discounts on the orders paid, reimbursed to the retailer. */
  discountReimbursementPaise: bigint;
  storeCashHeldPaise: bigint;
  commissionPaise: bigint;
  commissionTaxPaise: bigint;
  tcsPaise: bigint;
  tdsPaise: bigint;
  /** Refunds that are not returns (goodwill / issue refunds) on the orders paid. */
  refundsHeldPaise: bigint;
  disputeHoldPaise: bigint;
  adjustmentsPaise: bigint; // signed: manual-kind only (credit+, debit-)
  disputeLiabilitiesPaise: bigint; // signed: dispute_liability-kind only
  recoveriesPaise: bigint;
  carriedInPaise: bigint;
  /** Signed sum of every component. Negative means the store owes the platform. */
  rawNetPaise: bigint;
  /** What is wired: max(0, raw). */
  netPaise: bigint;
  /** What the store still owes after this cycle: max(0, -raw). Becomes next cycle's carried-in. */
  carriedForwardPaise: bigint;
  orderCount: number;
  orders: CycleOrderLine[];
  includedOrderIds: string[];
  activeHoldIds: string[];
  unattachedAdjustmentIds: string[];
  carryAdjustmentIds: string[];
  recoveryIds: string[];
};

/**
 * Settle one store's orders as of `at`. Orders already claimed by a payout keep their TDS snapshot; the
 * rest get the decision a payout made at `at` would make, taken oldest first so the order that crosses the
 * exemption threshold is the one the rule starts with.
 */
export async function settleOrders(
  exec: Executor,
  input: { storeId: string; orderIds: readonly string[]; at: Date },
): Promise<CycleOrderLine[]> {
  const rules = await readSettlementRules(exec);
  const loaded = await loadSettlementOrders(exec, input.orderIds);
  const tds = await loadTdsDecider(exec, input);
  // Keep the given order (oldest first) so a statement reads chronologically.
  const byId = new Map(loaded.map((l) => [l.id, l]));
  return input.orderIds.flatMap((id) => {
    const l = byId.get(id);
    if (!l) return [];
    const snapshot = l.order.tds ?? tds(computeOrderSettlement(l.order, rules).salesGrossPaise);
    return [
      { orderId: id, settlement: computeOrderSettlement({ ...l.order, tds: snapshot }, rules), tdsBase: snapshot?.base ?? null },
    ];
  });
}

/** What the store will earn from orders still inside their return window, if they close as they are. */
export async function computeAwaitingClose(
  exec: Executor,
  storeId: string,
): Promise<{ orders: CycleOrderLine[]; totals: SettlementTotals }> {
  const cutover = await readSettlementCutover(exec);
  const orderIds = await findAwaitingCloseOrderIds(exec, { storeId, cutover });
  const cycleOrders = await settleOrders(exec, { storeId, orderIds, at: new Date() });
  return { orders: cycleOrders, totals: sumSettlements(cycleOrders.map((o) => o.settlement)) };
}

export async function computeCycleAggregate(
  exec: Executor,
  input: {
    storeId: string;
    cutoff: Date;
    /** Pay exactly these orders (the historical run) instead of selecting by cut-off. */
    orderIds?: readonly string[] | undefined;
  },
): Promise<CycleAggregate> {
  const { storeId, cutoff } = input;

  const orderIds =
    input.orderIds ??
    (await findPayableOrderIds(exec, { storeId, cutoff, cutover: await readSettlementCutover(exec) }));
  const cycleOrders = await settleOrders(exec, { storeId, orderIds, at: cutoff });
  const totals: SettlementTotals = sumSettlements(cycleOrders.map((o) => o.settlement));

  // Active holds not yet bound to a payout.
  const holds = await exec
    .select({ id: payoutHolds.id, amountPaise: payoutHolds.amountPaise })
    .from(payoutHolds)
    .where(
      and(eq(payoutHolds.storeId, storeId), eq(payoutHolds.status, 'active'), isNull(payoutHolds.payoutId)),
    );
  const disputeHoldPaise = holds.reduce((a, h) => a + h.amountPaise, 0n);

  // Unattached adjustments, by kind.
  const adjustments = await exec
    .select({
      id: payoutAdjustments.id,
      direction: payoutAdjustments.direction,
      kind: payoutAdjustments.kind,
      amountPaise: payoutAdjustments.amountPaise,
    })
    .from(payoutAdjustments)
    .where(and(eq(payoutAdjustments.storeId, storeId), isNull(payoutAdjustments.payoutId)));
  let adjustmentsPaise = 0n;
  let disputeLiabilitiesPaise = 0n;
  let carriedInPaise = 0n; // positive = a debit carried in
  const unattachedAdjustmentIds: string[] = [];
  const carryAdjustmentIds: string[] = [];
  for (const a of adjustments) {
    const signed = a.direction === 'credit' ? a.amountPaise : -a.amountPaise;
    if (a.kind === 'dispute_liability') disputeLiabilitiesPaise += signed;
    else if (a.kind === 'carry_forward') {
      carriedInPaise -= signed;
      carryAdjustmentIds.push(a.id);
    } else adjustmentsPaise += signed;
    unattachedAdjustmentIds.push(a.id);
  }

  // Refunds/returns that landed after an earlier payout already paid the order.
  const recoveries = await exec
    .select({ id: postPayoutRecoveries.id, debit: postPayoutRecoveries.plannedDebitPaise })
    .from(postPayoutRecoveries)
    .where(
      and(
        eq(postPayoutRecoveries.storeId, storeId),
        eq(postPayoutRecoveries.status, 'planned'),
        lte(postPayoutRecoveries.scheduledFor, cutoff),
      ),
    );
  const recoveriesPaise = recoveries.reduce((a, r) => a + BigInt(r.debit), 0n);

  const rawNetPaise =
    totals.grossPaise -
    totals.feesWithheldPaise -
    totals.returnedItemsPaise +
    totals.reimbursementPaise -
    totals.storeCashHeldPaise -
    totals.commissionPaise -
    totals.commissionTaxPaise -
    totals.tcsPaise -
    totals.tdsPaise -
    totals.refundsPaise -
    disputeHoldPaise +
    adjustmentsPaise +
    disputeLiabilitiesPaise -
    recoveriesPaise -
    carriedInPaise;

  return {
    grossPaise: totals.grossPaise,
    feesWithheldPaise: totals.feesWithheldPaise,
    returnedItemsPaise: totals.returnedItemsPaise,
    discountReimbursementPaise: totals.reimbursementPaise,
    storeCashHeldPaise: totals.storeCashHeldPaise,
    commissionPaise: totals.commissionPaise,
    commissionTaxPaise: totals.commissionTaxPaise,
    tcsPaise: totals.tcsPaise,
    tdsPaise: totals.tdsPaise,
    refundsHeldPaise: totals.refundsPaise,
    disputeHoldPaise,
    adjustmentsPaise,
    disputeLiabilitiesPaise,
    recoveriesPaise,
    carriedInPaise,
    rawNetPaise,
    netPaise: rawNetPaise > 0n ? rawNetPaise : 0n,
    carriedForwardPaise: rawNetPaise < 0n ? -rawNetPaise : 0n,
    orderCount: cycleOrders.length,
    orders: cycleOrders,
    includedOrderIds: cycleOrders.map((o) => o.orderId),
    activeHoldIds: holds.map((h) => h.id),
    unattachedAdjustmentIds,
    carryAdjustmentIds,
    recoveryIds: recoveries.map((r) => r.id),
  };
}
