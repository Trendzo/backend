/**
 * Repair money left stranded by the order lifecycle BEFORE it became atomic (Phase 3).
 *
 * Until then three things were done after the order had already moved, with their failures
 * swallowed, so a crash or a transient error left them undone for good:
 *
 *   1. a delivered COD order whose payment never left `pending` (and so whose later returns
 *      refund nothing, and whose cash the store payout does not net);
 *   2. a cancelled order whose customer was never refunded what they had paid;
 *   3. a cancelled order whose redeemed loyalty points were never given back.
 *
 * Each is repaired through the SAME functions the live flow now uses, one order per transaction,
 * so the result is indistinguishable from the order having been handled correctly the first time.
 * Idempotent: a second run finds nothing, because each repair is derived from current money
 * truth rather than from a checklist of what was already attempted.
 *
 * A dry run executes the very same code and rolls every order's transaction back, so what it
 * reports is exactly what a real run would do — there is no separate "preview" logic to drift.
 */
import { and, eq, exists, inArray, or, sql } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { orders, payments, payoutOrders } from '@/db/schema/index.js';
import type { Tx } from '@/shared/db/executor.js';
import { restoreRedeemedPointsOnCancel } from '@/shared/loyalty/grant.js';
import { codGatewayRef } from '@/shared/payments/settle-cod.js';
import {
  createRefundForCancellationTx,
  finishCancellationRefund,
  type CancellationRefund,
} from '@/shared/refunds/create-cancellation-refund.js';

export type RepairStep = 'cod' | 'refund' | 'points';

/** The order ids a run may touch. A real run is bound to the plan a second admin approved. */
export type RepairPlan = Record<RepairStep, string[]>;

/** Called inside each order's transaction after it was repaired, so its audit row commits with it. */
export type RepairHook = (tx: Tx, done: { orderId: string; step: RepairStep; detail: Record<string, unknown> }) => Promise<void>;

export type RepairReport = {
  dryRun: boolean;
  /**
   * COD payments flipped to succeeded for orders that were delivered. NO driver cash-ledger entry
   * is written: when the cash was actually collected is unknowable now, and inventing a liability
   * against a driver is worse than leaving a gap ops can see. `assignedAgentId` is listed so any
   * driver who really did hold this cash can be reconciled by hand.
   *
   * `codCollectedPaise` is recorded ONLY for store-held cash. Settlement nets it off the store's
   * payout, and for a driver-held order the store never had that cash, so recording it there would
   * under-pay the store (`driverHeld` rows keep it at 0, exactly like a driver delivery whose cash
   * sits in the driver's ledger).
   */
  codSettled: Array<{
    orderId: string;
    paymentId: string;
    amountPaise: number;
    assignedAgentId: string | null;
    driverHeld: boolean;
  }>;
  /**
   * Store-held COD that was already paid out to the store as if the store had not held the cash.
   * Not touched: changing the order's money truth now would not recover anything, and a payout
   * recovery needs a decision (an adjustment through the payout controls). Listed so ops can make it.
   */
  needsReview: Array<{ orderId: string; reason: 'cod_cash_already_paid_out'; cashPaise: number }>;
  cancelRefunds: Array<{ orderId: string; refundId: string; totalRefundPaise: number }>;
  pointsRestored: Array<{ orderId: string; points: number }>;
  failed: Array<{ orderId: string; step: 'cod' | 'refund' | 'points'; error: string }>;
};

/** Thrown inside a dry run's transaction to roll it back after the work has been measured. */
class DryRunRollback extends Error {
  constructor() {
    super('dry run');
  }
}

async function inRepairTx<T>(database: typeof Db, dryRun: boolean, work: (tx: Parameters<Parameters<typeof Db.transaction>[0]>[0]) => Promise<T>): Promise<T> {
  let out: { value: T } | undefined;
  try {
    await database.transaction(async (tx) => {
      out = { value: await work(tx) };
      if (dryRun) throw new DryRunRollback();
    });
  } catch (err) {
    if (!(err instanceof DryRunRollback)) throw err;
  }
  return out!.value;
}

export async function repairStrandedOrderMoney(
  database: typeof Db,
  opts: { dryRun: boolean; scope?: RepairPlan; onRepaired?: RepairHook },
): Promise<RepairReport> {
  const { dryRun } = opts;
  const scope = opts.scope && {
    cod: new Set(opts.scope.cod),
    refund: new Set(opts.scope.refund),
    points: new Set(opts.scope.points),
  };
  const inScope = (step: RepairStep, orderId: string) => !scope || scope[step].has(orderId);
  const done: RepairHook = async (tx, d) => {
    if (!dryRun) await opts.onRepaired?.(tx, d);
  };
  const report: RepairReport = {
    dryRun,
    codSettled: [],
    needsReview: [],
    cancelRefunds: [],
    pointsRestored: [],
    failed: [],
  };

  // 1 ── delivered COD still pending ─────────────────────────────────────────────────────────
  const stuckCod = await database
    .select({
      orderId: orders.id,
      deliveryMethod: orders.deliveryMethod,
      assignedAgentId: orders.assignedAgentId,
      paymentId: payments.id,
      amountPaise: payments.amountPaise,
      paidOut: sql<boolean>`exists (select 1 from ${payoutOrders} where ${payoutOrders.orderId} = ${orders.id})`,
    })
    .from(orders)
    .innerJoin(payments, eq(payments.orderId, orders.id))
    .where(
      and(
        eq(orders.paymentMethod, 'cod'),
        inArray(orders.status, ['delivered', 'closed']),
        eq(payments.status, 'pending'),
      ),
    );
  for (const row of stuckCod) {
    if (!inScope('cod', row.orderId)) continue;
    // Same rule as `settleCodOnDelivery`: a driver holds the cash when one was assigned.
    const driverHeld = row.assignedAgentId !== null;
    if (!driverHeld && row.paidOut) {
      report.needsReview.push({
        orderId: row.orderId,
        reason: 'cod_cash_already_paid_out',
        cashPaise: row.amountPaise,
      });
      continue;
    }
    try {
      await inRepairTx(database, dryRun, async (tx) => {
        await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, row.orderId)).for('update');
        const [flipped] = await tx
          .update(payments)
          .set({
            status: 'succeeded',
            settledAt: new Date(),
            gatewayRef: codGatewayRef(row.paymentId, row.deliveryMethod),
          })
          .where(and(eq(payments.id, row.paymentId), eq(payments.status, 'pending')))
          .returning({ id: payments.id });
        if (!flipped) return;
        if (!driverHeld) {
          await tx.update(orders).set({ codCollectedPaise: row.amountPaise }).where(eq(orders.id, row.orderId));
        }
        report.codSettled.push({
          orderId: row.orderId,
          paymentId: row.paymentId,
          amountPaise: row.amountPaise,
          assignedAgentId: row.assignedAgentId,
          driverHeld,
        });
        await done(tx, {
          orderId: row.orderId,
          step: 'cod',
          detail: { paymentId: row.paymentId, amountPaise: row.amountPaise, driverHeld },
        });
      });
    } catch (err) {
      report.failed.push({ orderId: row.orderId, step: 'cod', error: (err as Error).message });
    }
  }

  // 2 ── cancelled, money taken, no refund ───────────────────────────────────────────────────
  const paidCancelled = await database
    .select({ id: orders.id })
    .from(orders)
    .where(
      and(
        eq(orders.status, 'cancelled'),
        or(
          sql`${orders.walletAppliedPaise} > 0`,
          exists(
            database
              .select({ one: sql`1` })
              .from(payments)
              .where(and(eq(payments.orderId, orders.id), eq(payments.status, 'succeeded'))),
          ),
        ),
      ),
    );
  const toFinish: CancellationRefund[] = [];
  for (const o of paidCancelled) {
    if (!inScope('refund', o.id)) continue;
    try {
      const refund = await inRepairTx(database, dryRun, async (tx) => {
        const made = await createRefundForCancellationTx(tx, {
          orderId: o.id,
          reason: 'order_cancelled:repair',
          actor: { type: 'system', id: 'system' },
        });
        if (made) {
          await done(tx, {
            orderId: o.id,
            step: 'refund',
            detail: { refundId: made.refundId, totalRefundPaise: made.totalRefundPaise },
          });
        }
        return made;
      });
      if (refund) {
        report.cancelRefunds.push({
          orderId: o.id,
          refundId: refund.refundId,
          totalRefundPaise: refund.totalRefundPaise,
        });
        if (!dryRun) toFinish.push(refund);
      }
    } catch (err) {
      report.failed.push({ orderId: o.id, step: 'refund', error: (err as Error).message });
    }
  }
  // After every transaction has committed: settle the tender legs, claw back, notify.
  for (const refund of toFinish) {
    await finishCancellationRefund(database, refund).catch((err) => {
      report.failed.push({ orderId: refund.post.orderId, step: 'refund', error: (err as Error).message });
    });
  }

  // 3 ── cancelled, points redeemed, never given back ────────────────────────────────────────
  const redeemedCancelled = await database
    .select({ id: orders.id })
    .from(orders)
    .where(and(eq(orders.status, 'cancelled'), sql`${orders.pointsRedeemedPaise} > 0`));
  for (const o of redeemedCancelled) {
    if (!inScope('points', o.id)) continue;
    try {
      const { restoredPoints } = await inRepairTx(database, dryRun, async (tx) => {
        const r = await restoreRedeemedPointsOnCancel(tx, o.id);
        if (r.restoredPoints > 0) {
          await done(tx, { orderId: o.id, step: 'points', detail: { points: r.restoredPoints } });
        }
        return r;
      });
      if (restoredPoints > 0) report.pointsRestored.push({ orderId: o.id, points: restoredPoints });
    } catch (err) {
      report.failed.push({ orderId: o.id, step: 'points', error: (err as Error).message });
    }
  }

  return report;
}
