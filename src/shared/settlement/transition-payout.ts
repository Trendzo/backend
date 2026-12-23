/**
 * §18 — Payout state machine. Every move is one compare-and-swap UPDATE (`casStatus`), so two
 * admins clicking at once produce one winner and one 409 — never two transitions.
 *
 *   pending    → processing | cancelled
 *   processing → completed | failed
 *   failed     → superseded   (only through `retryPayout`, which creates the replacement)
 *
 * Mark-complete writes bank_confirmation_ref + bank_confirmed_at.
 * Each transition fires a notification to the store accounts.
 */
import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client.js';
import {
  payoutAdjustments,
  payoutHolds,
  payoutOrders,
  payoutTransitions,
  payouts,
  postPayoutRecoveries,
} from '@/db/schema/index.js';
import { casStatus } from '@/shared/db/cas.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { newId } from '@/shared/ids.js';
import { notifyAllAdmins } from '@/shared/notify-admins.js';
import { notifyStoreAccounts } from '@/shared/notify-store.js';
import type { Executor } from '@/shared/db/executor.js';
import { lockStorePayouts } from './run-cycle.js';
import { enqueueCommissionInvoice } from './commission-invoice.js';

const UTR_PATTERN = /^[A-Z0-9]{12,22}$/;

/** Bank transfer references (NEFT/IMPS/RTGS/UPI UTR) are 12-22 alphanumerics; case is not significant. */
export function normalizeUtr(raw: string | undefined): string {
  const utr = (raw ?? '').replace(/[\s-]/g, '').toUpperCase();
  if (!UTR_PATTERN.test(utr)) {
    throw new AppError(
      422,
      ErrorCode.ValidationError,
      'Bank reference (UTR) must be 12-22 letters/digits as shown on the bank statement',
    );
  }
  return utr;
}

type PayoutStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled';

/** The single source status each target may be entered from. */
const FROM: Record<PayoutStatus, PayoutStatus | null> = {
  pending: null,
  processing: 'pending',
  completed: 'processing',
  failed: 'processing',
  cancelled: 'pending',
};

export async function transitionPayout(input: {
  payoutId: string;
  toStatus: PayoutStatus;
  actor: { type: 'admin' | 'system'; id: string };
  reason?: string;
  bankConfirmationRef?: string;
  failureReason?: string;
  /**
   * Runs inside the transition's transaction after the status move is won, before commit.
   * Throwing rolls the move back. Approvals and audit rows go here so they commit WITH it.
   */
  gate?: ((tx: Executor, payout: typeof payouts.$inferSelect) => Promise<void>) | undefined;
}): Promise<{ payoutId: string; toStatus: PayoutStatus }> {
  const { payoutId, toStatus } = input;
  const from = FROM[toStatus];
  if (!from) {
    throw new AppError(409, ErrorCode.InvalidState, `A payout cannot be moved to '${toStatus}'`);
  }
  const row = await db.query.payouts.findFirst({ where: eq(payouts.id, payoutId) });
  if (!row) throw new AppError(404, ErrorCode.NotFound, 'Payout not found');

  const now = new Date();
  const update: Partial<typeof payouts.$inferInsert> & { status: PayoutStatus } = { status: toStatus };
  if (toStatus === 'processing') update.initiatedAt = now;
  if (toStatus === 'completed') {
    update.completedAt = now;
    // The UTR is the only proof the transfer happened: required whenever money was wired.
    if (row.netPaise > 0n) {
      update.bankConfirmationRef = normalizeUtr(input.bankConfirmationRef);
      update.bankConfirmedAt = now;
    }
  }
  if (toStatus === 'failed') {
    update.failureReason = input.failureReason ?? input.reason ?? 'unspecified';
  }

  try {
  await db.transaction(async (tx) => {
    await lockStorePayouts(tx, row.storeId);
    const moved = await casStatus(tx, payouts, payoutId, from, update);
    await input.gate?.(tx, moved);
    // The commission is invoiced when the payout completes, in the same transaction as the completion.
    if (toStatus === 'completed') await enqueueCommissionInvoice(tx, payoutId);
    if (toStatus === 'cancelled') await releaseClaims(tx, payoutId);
    await tx.insert(payoutTransitions).values({
      id: newId('pyt'),
      payoutId,
      fromStatus: from,
      toStatus,
      actorType: input.actor.type,
      actorId: input.actor.id,
      reason: input.reason ?? null,
      at: now,
    });
  });
  } catch (err) {
    // One bank transfer can settle one payout: a reused UTR is the admin's mistake, not a crash.
    if ((err as { code?: string }).code === '23505' && String((err as { constraint?: string }).constraint).includes('bank_ref')) {
      throw new AppError(409, ErrorCode.InvalidState, 'That bank reference (UTR) is already recorded on another payout');
    }
    throw err;
  }

  // Notifications (best-effort).
  try {
    if (toStatus === 'processing') {
      await notifyStoreAccounts({
        storeId: row.storeId,
        kind: 'payout',
        title: 'Payout initiated',
        body: `Payout of ₹${Number(row.netPaise) / 100} sent to bank`,
        deepLink: `/payouts/${payoutId}`,
        payload: { payoutId, status: 'processing' },
      });
    }
    if (toStatus === 'completed') {
      await notifyStoreAccounts({
        storeId: row.storeId,
        kind: 'payout',
        title: input.bankConfirmationRef ? 'Bank confirmed payout receipt' : 'Payout processed',
        body: input.bankConfirmationRef
          ? `Reference: ${input.bankConfirmationRef}`
          : 'Funds credited to your bank',
        deepLink: `/payouts/${payoutId}`,
        payload: { payoutId, status: 'completed', bankConfirmationRef: input.bankConfirmationRef },
      });
    }
    if (toStatus === 'failed') {
      await notifyStoreAccounts({
        storeId: row.storeId,
        kind: 'payout',
        title: 'Payout failed',
        body: `Reason: ${update.failureReason}. Please update bank details and request retry.`,
        deepLink: `/payouts/${payoutId}`,
        payload: { payoutId, status: 'failed', failureReason: update.failureReason },
      });
      // §22 — admin queue must surface failed payouts.
      await notifyAllAdmins({
        kind: 'payout',
        title: 'Payout failed',
        body: `Store ${row.storeId}: ${update.failureReason}`,
        deepLink: `/admin/payouts/${payoutId}`,
        payload: { payoutId, storeId: row.storeId, failureReason: update.failureReason },
      });
    }
  } catch (err) {
    console.error(
      `[settlement] notification dispatch failed for payout ${payoutId}: ${(err as Error).message}`,
    );
  }

  return { payoutId, toStatus };
}

/**
 * Give back everything a payout had claimed: its orders become payable again, its holds,
 * adjustments and recoveries go back to the store's pool. Used when a pending payout is voided.
 */
async function releaseClaims(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], payoutId: string) {
  await tx.delete(payoutOrders).where(eq(payoutOrders.payoutId, payoutId));
  await tx.update(payoutHolds).set({ payoutId: null }).where(eq(payoutHolds.payoutId, payoutId));
  await tx.update(payoutAdjustments).set({ payoutId: null }).where(eq(payoutAdjustments.payoutId, payoutId));
  await tx
    .update(postPayoutRecoveries)
    .set({ payoutCycleId: null, status: 'planned', settledAt: null })
    .where(and(eq(postPayoutRecoveries.payoutCycleId, payoutId), eq(postPayoutRecoveries.status, 'debited')));
}

/**
 * Retry a failed payout. The original becomes `superseded` (terminal, so it can never be
 * retried twice) and a new `pending` payout takes over EVERYTHING it carried: same figures,
 * same orders, holds, adjustments and recoveries. Moving the claims — rather than copying them —
 * keeps "an order belongs to one payout" true throughout.
 */
export async function retryPayout(input: {
  payoutId: string;
  actor: { type: 'admin' | 'system'; id: string };
  gate?: ((tx: Executor, original: typeof payouts.$inferSelect) => Promise<void>) | undefined;
}): Promise<{ newPayoutId: string }> {
  const row = await db.query.payouts.findFirst({ where: eq(payouts.id, input.payoutId) });
  if (!row) throw new AppError(404, ErrorCode.NotFound, 'Payout not found');
  const newPayoutId = newId('pyo');
  await db.transaction(async (tx) => {
    await lockStorePayouts(tx, row.storeId);
    // The CAS is the gate: only one caller can supersede a failed payout.
    const original = await casStatus(tx, payouts, input.payoutId, 'failed', { status: 'superseded' });
    await input.gate?.(tx, original);
    const { id: _id, status: _s, createdAt: _c, initiatedAt: _i, completedAt: _d, gatewayPayoutId: _g,
      bankConfirmationRef: _b, bankConfirmedAt: _bc, statementMatchedAt: _sm, failureReason: _f, ...carried } = original;
    await tx.insert(payouts).values({
      ...carried,
      id: newPayoutId,
      status: 'pending',
      retryCount: original.retryCount + 1,
      previousPayoutId: original.id,
    });
    await tx.update(payoutOrders).set({ payoutId: newPayoutId }).where(eq(payoutOrders.payoutId, original.id));
    await tx.update(payoutHolds).set({ payoutId: newPayoutId }).where(eq(payoutHolds.payoutId, original.id));
    await tx
      .update(payoutAdjustments)
      .set({ payoutId: newPayoutId })
      .where(eq(payoutAdjustments.payoutId, original.id));
    await tx
      .update(postPayoutRecoveries)
      .set({ payoutCycleId: newPayoutId })
      .where(eq(postPayoutRecoveries.payoutCycleId, original.id));
    await tx.insert(payoutTransitions).values([
      {
        id: newId('pyt'),
        payoutId: original.id,
        fromStatus: 'failed',
        toStatus: 'superseded',
        actorType: input.actor.type,
        actorId: input.actor.id,
        reason: `retried_as_${newPayoutId}`,
      },
      {
        id: newId('pyt'),
        payoutId: newPayoutId,
        fromStatus: null,
        toStatus: 'pending',
        actorType: input.actor.type,
        actorId: input.actor.id,
        reason: `retry_of_${original.id}`,
      },
    ]);
  });
  return { newPayoutId };
}

