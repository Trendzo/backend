/**
 * The statement between ClosetX and one seller: what was owed at the start of the month, every movement with
 * the document behind it, and what is owed at the end. It is derived from the payout ledger itself, so there
 * is nothing to keep in step.
 *
 * Positive amounts increase what ClosetX owes the seller. A payout reduces it only once the bank transfer is
 * complete, so the balance is money not yet received. At any instant:
 *
 *   balance = what a payout run would pay now + payouts created but not yet received
 *
 * `reconcileBalance` checks that identity; the invariant checker runs it for every store.
 */
import { and, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import {
  billingStatements,
  orders,
  payoutAdjustments,
  payoutHolds,
  payoutOrders,
  payouts,
  postPayoutRecoveries,
} from '@/db/schema/index.js';
import type { Executor } from '@/shared/db/executor.js';
import { istMonthRange } from '@/shared/time/ist.js';
import { findPayableOrderIds, readSettlementCutover } from './load.js';
import { computeCycleAggregate, settleOrders } from './payout-math.js';
import { findOwedOrderIds } from './reconstruct.js';

export type OrderFigures = {
  salesPaise: number;
  commissionPaise: number;
  commissionTaxPaise: number;
  tcsPaise: number;
  tdsPaise: number;
  storeCashHeldPaise: number;
  refundsPaise: number;
};

export type StatementLine = {
  at: string;
  kind: 'order' | 'hold' | 'adjustment' | 'recovery' | 'payout';
  /** The order, hold, adjustment, recovery or payout this line comes from. */
  refId: string;
  label: string;
  amountPaise: number;
  /** Order lines only: how the amount was arrived at. */
  figures?: OrderFigures;
};

export type RetailerStatement = {
  period: string;
  openingPaise: number;
  /** Changes made after the previous month was closed that belong to it or earlier. */
  correctionPaise: number;
  lines: StatementLine[];
  totals: OrderFigures & { holdsPaise: number; adjustmentsPaise: number; recoveriesPaise: number; payoutsPaise: number };
  closingPaise: number;
  /** Closed sales from before settlement started that are still being checked. Not in the balance. */
  underReviewPaise: number;
};

const ZERO_FIGURES: OrderFigures = {
  salesPaise: 0,
  commissionPaise: 0,
  commissionTaxPaise: 0,
  tcsPaise: 0,
  tdsPaise: 0,
  storeCashHeldPaise: 0,
  refundsPaise: 0,
};

type Event = Omit<StatementLine, 'at'> & { at: Date };

/** Every movement of the store's balance up to now, unsorted. */
async function loadEvents(exec: Executor, storeId: string, now: Date): Promise<Event[]> {
  const cutover = await readSettlementCutover(exec);
  const events: Event[] = [];
  const onLedger = sql`${payouts.calcVersion} >= 2`;

  const claimed = await exec
    .select({ line: payoutOrders, closedAt: orders.closedAt, deliveredAt: orders.deliveredAt, paidAt: payouts.createdAt })
    .from(payoutOrders)
    .innerJoin(orders, eq(orders.id, payoutOrders.orderId))
    .innerJoin(payouts, eq(payouts.id, payoutOrders.payoutId))
    .where(and(eq(payoutOrders.storeId, storeId), onLedger));
  for (const { line: p, closedAt, deliveredAt, paidAt } of claimed) {
    // A sale from before the cut-over enters the balance when a historical run takes it on.
    const at = closedAt && deliveredAt && deliveredAt >= cutover ? closedAt : paidAt;
    events.push({
      at,
      kind: 'order',
      refId: p.orderId,
      label: `Order ${p.orderId}`,
      amountPaise: Number(p.netPaise),
      figures: {
        salesPaise: Number(p.grossPaise - p.feesWithheldPaise - p.returnedItemsPaise + p.reimbursementPaise),
        commissionPaise: Number(p.commissionPaise),
        commissionTaxPaise: Number(p.commissionTaxPaise),
        tcsPaise: Number(p.tcsPaise),
        tdsPaise: Number(p.tdsPaise),
        storeCashHeldPaise: Number(p.storeCashHeldPaise),
        refundsPaise: Number(p.refundsPaise),
      },
    });
  }

  const unclaimedIds = await findPayableOrderIds(exec, { storeId, cutoff: now, cutover });
  if (unclaimedIds.length > 0) {
    const closed = new Map(
      (await exec.select({ id: orders.id, closedAt: orders.closedAt }).from(orders).where(inArray(orders.id, unclaimedIds))).map(
        (o) => [o.id, o.closedAt!],
      ),
    );
    for (const { orderId, settlement: s } of await settleOrders(exec, { storeId, orderIds: unclaimedIds, at: now })) {
      events.push({
        at: closed.get(orderId)!,
        kind: 'order',
        refId: orderId,
        label: `Order ${orderId}`,
        amountPaise: s.netPaise,
        figures: {
          salesPaise: s.grossPaise - s.feesWithheldPaise - s.returnedItemsPaise + s.reimbursementPaise,
          commissionPaise: s.commissionPaise,
          commissionTaxPaise: s.commissionTaxPaise,
          tcsPaise: s.tcsPaise,
          tdsPaise: s.tdsPaise,
          storeCashHeldPaise: s.storeCashHeldPaise,
          refundsPaise: s.refundsPaise,
        },
      });
    }
  }

  const holds = await exec
    .select({ hold: payoutHolds })
    .from(payoutHolds)
    .leftJoin(payouts, eq(payouts.id, payoutHolds.payoutId))
    .where(
      and(eq(payoutHolds.storeId, storeId), or(and(isNull(payoutHolds.payoutId), eq(payoutHolds.status, 'active')), onLedger)),
    );
  for (const { hold } of holds) {
    events.push({ at: hold.createdAt, kind: 'hold', refId: hold.id, label: `Held: ${hold.reason}`, amountPaise: -Number(hold.amountPaise) });
  }

  // A carried-forward shortfall is this same balance being below zero, so it is not a movement.
  const adjustments = await exec
    .select({ a: payoutAdjustments })
    .from(payoutAdjustments)
    .leftJoin(payouts, eq(payouts.id, payoutAdjustments.payoutId))
    .where(
      and(
        eq(payoutAdjustments.storeId, storeId),
        ne(payoutAdjustments.kind, 'carry_forward'),
        or(isNull(payoutAdjustments.payoutId), onLedger),
      ),
    );
  for (const { a } of adjustments) {
    events.push({
      at: a.createdAt,
      kind: 'adjustment',
      refId: a.id,
      label: a.reason,
      amountPaise: a.direction === 'credit' ? Number(a.amountPaise) : -Number(a.amountPaise),
    });
  }

  const recoveries = await exec
    .select({ r: postPayoutRecoveries })
    .from(postPayoutRecoveries)
    .leftJoin(payouts, eq(payouts.id, postPayoutRecoveries.payoutCycleId))
    .where(
      and(
        eq(postPayoutRecoveries.storeId, storeId),
        or(eq(postPayoutRecoveries.status, 'planned'), and(eq(postPayoutRecoveries.status, 'debited'), onLedger)),
      ),
    );
  for (const { r } of recoveries) {
    events.push({
      at: r.scheduledFor,
      kind: 'recovery',
      refId: r.id,
      label: `Returned after payment: order ${r.orderId}`,
      amountPaise: -r.plannedDebitPaise,
    });
  }

  const received = await exec
    .select()
    .from(payouts)
    .where(and(eq(payouts.storeId, storeId), onLedger, eq(payouts.status, 'completed')));
  for (const p of received) {
    if (p.netPaise === 0n || !p.completedAt) continue;
    events.push({
      at: p.completedAt,
      kind: 'payout',
      refId: p.id,
      label: `Paid to your bank${p.bankConfirmationRef ? ` (UTR ${p.bankConfirmationRef})` : ''}`,
      amountPaise: -Number(p.netPaise),
    });
  }

  return events;
}

const sumOf = (rows: readonly { amountPaise: number }[]) => rows.reduce((a, r) => a + r.amountPaise, 0);

export async function buildRetailerStatement(
  exec: Executor,
  input: { storeId: string; period: string },
): Promise<RetailerStatement> {
  const { storeId, period } = input;
  const { start, end } = istMonthRange(period);
  const events = await loadEvents(exec, storeId, new Date());

  const computedOpening = sumOf(events.filter((e) => e.at < start));
  const inMonth = events
    .filter((e) => e.at >= start && e.at < end)
    .sort((a, b) => a.at.getTime() - b.at.getTime() || a.refId.localeCompare(b.refId));

  // The next month opens where the closed one ended; whatever changed since is shown, not folded in.
  const previousMonth = new Date(start.getTime() - 1);
  const [closed] = await exec
    .select({ closingPaise: billingStatements.closingPaise })
    .from(billingStatements)
    .where(
      and(
        eq(billingStatements.storeId, storeId),
        eq(billingStatements.status, 'closed'),
        eq(billingStatements.period, new Date(previousMonth.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 7)),
      ),
    )
    .limit(1);
  const openingPaise = closed?.closingPaise == null ? computedOpening : Number(closed.closingPaise);

  const totals = { ...ZERO_FIGURES, holdsPaise: 0, adjustmentsPaise: 0, recoveriesPaise: 0, payoutsPaise: 0 };
  for (const e of inMonth) {
    if (e.figures) {
      for (const k of Object.keys(ZERO_FIGURES) as Array<keyof OrderFigures>) totals[k] += e.figures[k];
    } else if (e.kind === 'hold') totals.holdsPaise += e.amountPaise;
    else if (e.kind === 'adjustment') totals.adjustmentsPaise += e.amountPaise;
    else if (e.kind === 'recovery') totals.recoveriesPaise += e.amountPaise;
    else totals.payoutsPaise += e.amountPaise;
  }

  const owed = await findOwedOrderIds(exec, { storeId });
  const underReview = await settleOrders(exec, { storeId, orderIds: owed, at: new Date() });

  return {
    period,
    openingPaise,
    correctionPaise: computedOpening - openingPaise,
    lines: inMonth.map((e) => ({ ...e, at: e.at.toISOString() })),
    totals,
    closingPaise: computedOpening + sumOf(inMonth),
    underReviewPaise: underReview.reduce((a, o) => a + o.settlement.netPaise, 0),
  };
}

export type BalanceCheck = {
  balancePaise: number;
  payableNowPaise: number;
  notReceivedPaise: number;
  differencePaise: number;
};

/** The identity in the header, evaluated now. A non-zero difference means a movement is missing or counted twice. */
export async function reconcileBalance(exec: Executor, storeId: string): Promise<BalanceCheck> {
  const now = new Date();
  const balancePaise = sumOf(await loadEvents(exec, storeId, now));
  const payableNowPaise = Number((await computeCycleAggregate(exec, { storeId, cutoff: now })).rawNetPaise);
  const open = await exec
    .select({ netPaise: payouts.netPaise })
    .from(payouts)
    .where(
      and(eq(payouts.storeId, storeId), sql`${payouts.calcVersion} >= 2`, inArray(payouts.status, ['pending', 'processing', 'failed'])),
    );
  const notReceivedPaise = open.reduce((a, p) => a + Number(p.netPaise), 0);
  return { balancePaise, payableNowPaise, notReceivedPaise, differencePaise: balancePaise - payableNowPaise - notReceivedPaise };
}
