/**
 * Rebuilding which orders the pre-0094 payouts paid, and listing what history still owes.
 *
 * Old payouts stored totals only. The old selector took `status = 'delivered'` orders whose
 * `delivered_at` fell in the payout's window, so an order a legacy payout paid is one that was
 * delivered in that window and was still `delivered` (not closed, not cancelled) when the
 * payout was created. That is reconstructed here and then PROVEN: the candidates' grand totals
 * must equal the payout's recorded gross. A payout that does not reconcile claims nothing and
 * becomes an exception for an admin — a wrong guess would either re-pay history or hide a debt.
 *
 * The new selector never needs this to be right: it only pays orders delivered at/after the
 * settlement cut-over. Reconstruction only keeps the history honest (which closed orders were
 * paid, which are owed, which are in doubt).
 */
import { and, eq, inArray, lt, notExists, notInArray, sql } from 'drizzle-orm';
import {
  orderTransitions,
  orders,
  payoutOrders,
  payouts,
  settlementExceptions,
} from '@/db/schema/index.js';
import type { Executor } from '@/shared/db/executor.js';
import { newId } from '@/shared/ids.js';
import { readSettlementCutover } from './load.js';

export type ReconstructionReport = {
  payoutsExamined: number;
  payoutsReconstructed: number;
  ordersClaimed: number;
  mismatches: number;
  duplicatePayments: number;
};

async function recordException(
  exec: Executor,
  e: {
    kind: 'reconstruction_mismatch' | 'duplicate_payment';
    payoutId: string;
    storeId: string;
    expected: bigint;
    found: bigint;
    orderIds: string[];
  },
): Promise<boolean> {
  const inserted = await exec
    .insert(settlementExceptions)
    .values({
      id: newId('sex'),
      kind: e.kind,
      payoutId: e.payoutId,
      storeId: e.storeId,
      expectedPaise: e.expected,
      foundPaise: e.found,
      orderIds: e.orderIds,
    })
    .onConflictDoNothing()
    .returning({ id: settlementExceptions.id });
  return inserted.length > 0;
}

/** Idempotent: safe to run again; nothing already claimed or reported is touched. */
export async function reconstructLegacyPayouts(exec: Executor): Promise<ReconstructionReport> {
  const report: ReconstructionReport = {
    payoutsExamined: 0,
    payoutsReconstructed: 0,
    ordersClaimed: 0,
    mismatches: 0,
    duplicatePayments: 0,
  };

  // A failed legacy payout moved no money; its retry (if any) is a separate live row.
  const legacy = await exec
    .select()
    .from(payouts)
    .where(and(eq(payouts.calcVersion, 1), notInArray(payouts.status, ['failed', 'superseded', 'cancelled'])))
    .orderBy(payouts.createdAt, payouts.id);

  for (const p of legacy) {
    report.payoutsExamined += 1;
    const alreadyDone = await exec
      .select({ one: sql`1` })
      .from(payoutOrders)
      .where(eq(payoutOrders.payoutId, p.id))
      .limit(1);
    if (alreadyDone.length > 0) continue;

    const candidates = await exec
      .select({ id: orders.id, grandTotalPaise: orders.grandTotalPaise })
      .from(orders)
      .where(
        and(
          eq(orders.storeId, p.storeId),
          sql`${orders.deliveredAt} >= ${p.cycleStart}`,
          lt(orders.deliveredAt, p.cycleEnd),
          // Still `delivered` when the payout ran: no closing/cancelling move before it.
          notExists(
            exec
              .select({ one: sql`1` })
              .from(orderTransitions)
              .where(
                and(
                  eq(orderTransitions.orderId, orders.id),
                  inArray(orderTransitions.toStatus, ['closed', 'cancelled']),
                  sql`${orderTransitions.at} <= ${p.createdAt}`,
                ),
              ),
          ),
        ),
      );
    const found = candidates.reduce((a, c) => a + BigInt(c.grandTotalPaise), 0n);
    const ids = candidates.map((c) => c.id);

    if (found !== p.grossPaise) {
      if (await recordException(exec, {
        kind: 'reconstruction_mismatch',
        payoutId: p.id,
        storeId: p.storeId,
        expected: p.grossPaise,
        found,
        orderIds: ids,
      })) report.mismatches += 1;
      continue;
    }

    // Earliest payout keeps an order; a later claim on it is a double payment to report.
    const claimed = ids.length
      ? await exec
          .select({ orderId: payoutOrders.orderId })
          .from(payoutOrders)
          .where(inArray(payoutOrders.orderId, ids))
      : [];
    const taken = new Set(claimed.map((c) => c.orderId));
    const free = candidates.filter((c) => !taken.has(c.id));
    if (free.length > 0) {
      await exec.insert(payoutOrders).values(
        free.map((c) => ({
          orderId: c.id,
          payoutId: p.id,
          storeId: p.storeId,
          calcVersion: 1,
          grossPaise: BigInt(c.grandTotalPaise),
          // Per-order figures of a legacy payout are not recoverable; only the claim is recorded.
          netPaise: 0n,
        })),
      );
      report.ordersClaimed += free.length;
    }
    report.payoutsReconstructed += 1;
    const dupes = candidates.filter((c) => taken.has(c.id));
    if (dupes.length > 0) {
      if (await recordException(exec, {
        kind: 'duplicate_payment',
        payoutId: p.id,
        storeId: p.storeId,
        expected: 0n,
        found: dupes.reduce((a, c) => a + BigInt(c.grandTotalPaise), 0n),
        orderIds: dupes.map((c) => c.id),
      })) report.duplicatePayments += 1;
    }
  }
  return report;
}

/**
 * Closed orders delivered before the cut-over that no payout claimed and no open exception
 * puts in doubt: money history owes the retailer. Paid only by an approved historical run.
 */
export async function findOwedOrderIds(exec: Executor, input: { storeId?: string | undefined } = {}): Promise<string[]> {
  const cutover = await readSettlementCutover(exec);
  const doubtful = await exec
    .select({ orderIds: settlementExceptions.orderIds })
    .from(settlementExceptions)
    .where(and(eq(settlementExceptions.status, 'open'), eq(settlementExceptions.kind, 'reconstruction_mismatch')));
  const inDoubt = new Set(doubtful.flatMap((d) => d.orderIds));

  const rows = await exec
    .select({ id: orders.id })
    .from(orders)
    .where(
      and(
        eq(orders.status, 'closed'),
        lt(orders.deliveredAt, cutover),
        input.storeId ? eq(orders.storeId, input.storeId) : undefined,
        notExists(exec.select({ one: sql`1` }).from(payoutOrders).where(eq(payoutOrders.orderId, orders.id))),
      ),
    )
    .orderBy(orders.closedAt, orders.id);
  return rows.map((r) => r.id).filter((id) => !inDoubt.has(id));
}
