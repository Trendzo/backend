/**
 * §18 — Dispute holds. An active, unattached hold is pulled into the store's next payout run
 * and withheld from it (the payout records the amount and binds the hold to itself).
 *
 * Releasing a hold gives that money back to the retailer:
 *   - not yet in any payout          → just marked released; the next run simply doesn't withhold it
 *   - already bound to a payout      → marked released AND a credit adjustment is written so the
 *     money is paid in the store's next cycle. The bound payout is never rewritten: it may already
 *     be wired, and one rule for every payout state is easier to audit than a rebalance that
 *     only works while a payout is still pending. (To release money sooner, void the pending
 *     payout: its holds go back to unattached.)
 *
 * Pass `{ tx }` so a release commits with the decision that caused it.
 */
import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { customerIssues, payoutHolds } from '@/db/schema/index.js';
import type { Executor } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { newId } from '@/shared/ids.js';
import { recordAdjustment } from './adjustments.js';

export async function createHold(
  input: {
    storeId: string;
    disputeId: string;
    amountPaise: bigint | number;
    reason: string;
    adminId: string;
  },
  opts: { tx?: Executor } = {},
): Promise<{ holdId: string }> {
  const exec = opts.tx ?? db;
  const amount = typeof input.amountPaise === 'bigint' ? input.amountPaise : BigInt(input.amountPaise);
  if (amount <= 0n) {
    throw new AppError(422, ErrorCode.ValidationError, 'Hold amount must be greater than zero');
  }
  // A hold must be about a real dispute of THIS store: otherwise it can never be released
  // by a decision and silently freezes a retailer's money.
  const [issue] = await exec
    .select({ storeId: customerIssues.storeId, status: customerIssues.status })
    .from(customerIssues)
    .where(eq(customerIssues.id, input.disputeId))
    .limit(1);
  if (!issue || issue.storeId !== input.storeId) {
    throw new AppError(422, ErrorCode.ValidationError, 'Dispute not found for this store');
  }
  if (issue.status === 'decided') {
    throw new AppError(409, ErrorCode.InvalidState, 'That dispute is already decided');
  }
  const id = newId('phd');
  await exec.insert(payoutHolds).values({
    id,
    storeId: input.storeId,
    disputeId: input.disputeId,
    amountPaise: amount,
    reason: input.reason,
    status: 'active',
    createdByAdminId: input.adminId,
  });
  return { holdId: id };
}

export async function releaseHold(
  input: { holdId: string; reason: string; adminId: string },
  opts: { tx?: Executor } = {},
): Promise<{ holdId: string; creditAdjustmentId: string | null }> {
  const run = async (exec: Executor) => {
    // One statement decides the winner: only one release of a hold can succeed.
    const [hold] = await exec
      .update(payoutHolds)
      .set({
        status: 'released',
        releasedAt: new Date(),
        releasedReason: input.reason,
        releasedByAdminId: input.adminId,
      })
      .where(and(eq(payoutHolds.id, input.holdId), eq(payoutHolds.status, 'active')))
      .returning();
    if (!hold) {
      const [current] = await exec.select().from(payoutHolds).where(eq(payoutHolds.id, input.holdId)).limit(1);
      if (!current) throw new AppError(404, ErrorCode.NotFound, 'Hold not found');
      throw new AppError(409, ErrorCode.InvalidState, `Hold is '${current.status}', not 'active'`);
    }
    let creditAdjustmentId: string | null = null;
    if (hold.payoutId) {
      const r = await recordAdjustment(
        {
          storeId: hold.storeId,
          direction: 'credit',
          amountPaise: hold.amountPaise,
          reason: `Hold ${hold.id} released (${input.reason}); it was withheld from payout ${hold.payoutId}`,
          adminId: input.adminId,
        },
        { tx: exec },
      );
      creditAdjustmentId = r.adjustmentId;
    }
    return { holdId: hold.id, creditAdjustmentId };
  };
  return opts.tx ? run(opts.tx) : db.transaction(run);
}

/** Releases every active hold on a dispute. Joins the caller's transaction when given one. */
export async function autoReleaseHoldsForDispute(
  disputeId: string,
  adminId: string,
  opts: { tx?: Executor } = {},
): Promise<number> {
  const exec = opts.tx ?? db;
  const active = await exec
    .select({ id: payoutHolds.id })
    .from(payoutHolds)
    .where(and(eq(payoutHolds.disputeId, disputeId), eq(payoutHolds.status, 'active')));
  for (const h of active) {
    await releaseHold({ holdId: h.id, reason: 'dispute_resolved', adminId }, opts);
  }
  return active.length;
}
