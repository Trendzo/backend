/**
 * The refund leg state machine for money that goes back through a rail (not wallet / cash).
 *
 *     pending ──claim──▶ processing ──accepted+final──▶ succeeded
 *        ▲                   │   └─accepted, in flight─▶ (stays processing, gateway ref recorded;
 *        │                   │                          the gateway's webhook finishes it)
 *        └─indeterminate─────┤
 *                            └─rejected / gateway says failed─▶ failed  (+ a successor leg, pending)
 *
 * One executor: the outbox job `refund.tender_leg` (and an admin's retry, which calls the same
 * function). The claim is a compare-and-swap, so two executors can never both own a leg; a worker
 * that died mid-call leaves a stale claim that is reclaimed after the outbox's visibility timeout,
 * and the lookup-before-send in `sendGatewayRefund` makes re-driving it safe.
 *
 * A definitive failure creates a SUCCESSOR leg that is NOT queued — it waits on the admin retry
 * desk. Auto-queueing it would loop forever against a gateway that keeps refusing (a payment that
 * is already fully refunded, say).
 */
import { and, eq, inArray, lt, or, sql } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { payments, refundDisbursements } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { notifyAllAdmins } from '@/shared/notify-admins.js';
import { sendGatewayRefund } from '@/shared/payments/gateway-refund.js';
import { isRazorpayPaymentRef } from '@/shared/payments/razorpay.js';
import { rollUpRefundStatus } from '@/shared/refunds/rollup.js';
import { applyWalletDelta } from '@/shared/wallet/apply-delta.js';
import type { ActorType } from '@/shared/orders/state-machine.js';
import { inTransaction, type DbOrTx, type Tx } from '@/shared/db/executor.js';

/** Past the outbox's visibility timeout, so a live executor's claim is never stolen. */
const STALE_CLAIM_MS = 10 * 60_000;

export type TenderLegOutcome =
  /** The refund is final. */
  | 'succeeded'
  /** The gateway has it and it is in flight; the webhook finishes it. */
  | 'processing'
  /** Definitively failed; a successor leg is waiting on the admin retry desk. */
  | 'failed'
  /** Waiting for a human (manual payout desk) or re-routed there. */
  | 'pending'
  /** Outcome unknown; the leg is released and must be retried. */
  | 'indeterminate'
  /** Another executor owns it right now. */
  | 'in_flight';

type Leg = typeof refundDisbursements.$inferSelect;

/** Claim a leg for a gateway call. Returns the claimed row, or null if it is not claimable. */
async function claimLeg(database: DbOrTx, id: string): Promise<Leg | null> {
  const staleBefore = new Date(Date.now() - STALE_CLAIM_MS);
  const [claimed] = await database
    .update(refundDisbursements)
    .set({ status: 'processing', claimedAt: new Date(), attempts: sql`${refundDisbursements.attempts} + 1` })
    .where(
      and(
        eq(refundDisbursements.id, id),
        eq(refundDisbursements.destination, 'original_tender'),
        or(
          eq(refundDisbursements.status, 'pending'),
          // A crashed executor's claim. Only a leg with no gateway ref is reclaimable: one that
          // already has a ref was ACCEPTED, and is waiting on the webhook, not on us.
          and(
            eq(refundDisbursements.status, 'processing'),
            sql`${refundDisbursements.gatewayRef} IS NULL`,
            lt(refundDisbursements.claimedAt, staleBefore),
          ),
        ),
      ),
    )
    .returning();
  return claimed ?? null;
}

export async function settleTenderLeg(database: typeof Db, disbursementId: string): Promise<TenderLegOutcome> {
  const leg = await database.query.refundDisbursements.findFirst({
    where: eq(refundDisbursements.id, disbursementId),
    with: { sourcePayment: { columns: { gatewayRef: true } } },
  });
  if (!leg) throw new AppError(404, ErrorCode.DisbursementNotFound, 'Disbursement not found');

  if (leg.destination === 'wallet' || leg.destination === 'cash') {
    throw new AppError(
      500,
      ErrorCode.InternalError,
      `A '${leg.destination}' disbursement is settled by its own path, not by the tender settler`,
    );
  }

  if (leg.destination === 'manual_payout') {
    // Deliberately touches nothing: the leg stays 'pending' until a human moves real money and
    // records the reference. This is the branch that used to lie.
    await rollUpRefundStatus(database, leg.refundId);
    await notifyAllAdmins({
      kind: 'system',
      title: 'Manual payout needed',
      body: `Refund ${leg.refundId}: ₹${(leg.amountPaise / 100).toFixed(2)} has no automatic rail and is waiting on the payout desk.`,
      deepLink: '/admin/refunds/payout-desk',
      payload: { refundId: leg.refundId, disbursementId: leg.id },
    }).catch(() => undefined);
    return 'pending';
  }

  if (leg.status === 'succeeded') return 'succeeded';
  if (leg.status === 'failed') return 'failed';

  const sourceRef = leg.sourcePayment?.gatewayRef ?? null;
  if (!isRazorpayPaymentRef(sourceRef)) {
    // Written before rails were decided at creation (or its payment was never a gateway capture):
    // there is nothing to reverse through the gateway. Park it on the desk instead of failing forever.
    const [rerouted] = await database
      .update(refundDisbursements)
      .set({
        destination: 'manual_payout',
        settlementNote: `Unrefundable source reference '${sourceRef ?? 'none'}'`,
      })
      .where(and(eq(refundDisbursements.id, leg.id), eq(refundDisbursements.status, 'pending')))
      .returning({ id: refundDisbursements.id });
    if (!rerouted) return 'in_flight';
    return settleTenderLeg(database, leg.id);
  }

  const claimed = await claimLeg(database, leg.id);
  if (!claimed) {
    const now = await database.query.refundDisbursements.findFirst({
      where: eq(refundDisbursements.id, leg.id),
      columns: { status: true, gatewayRef: true },
    });
    if (now?.status === 'succeeded') return 'succeeded';
    if (now?.status === 'failed') return 'failed';
    // Accepted by the gateway and waiting on its webhook, or claimed by another executor right now.
    return now?.status === 'processing' && now.gatewayRef ? 'processing' : 'in_flight';
  }

  const outcome = await sendGatewayRefund({
    key: leg.id,
    sourceGatewayRef: sourceRef!,
    amountPaise: leg.amountPaise,
  });

  if (outcome.kind === 'accepted') {
    if (outcome.final) {
      await markLegSucceeded(database, leg.id, outcome.gatewayRef, outcome.at);
      return 'succeeded';
    }
    // In flight at the gateway: remember its refund id (so the webhook can find the leg) and stay
    // 'processing'. Not succeeded — the customer's money is not back yet.
    await database
      .update(refundDisbursements)
      .set({ gatewayRef: outcome.gatewayRef })
      .where(eq(refundDisbursements.id, leg.id));
    await rollUpRefundStatus(database, leg.refundId);
    return 'processing';
  }

  if (outcome.kind === 'rejected') {
    await database.transaction((tx) =>
      failTenderLeg(tx, {
        disbursementId: leg.id,
        reason: outcome.message,
        failureCode: outcome.code,
        actor: { type: 'system', id: 'refund-executor' },
        gatewayConfirmed: false,
      }),
    );
    await notifyAllAdmins({
      kind: 'system',
      title: 'Gateway refund failed — needs retry',
      body: `Refund ${leg.refundId}: ${outcome.message}`,
      payload: { refundId: leg.refundId, disbursementId: leg.id },
    }).catch(() => undefined);
    return 'failed';
  }

  // Unknown outcome: release the claim so the retry can take it immediately, keep why.
  await database
    .update(refundDisbursements)
    .set({ status: 'pending', claimedAt: null, failureMessage: outcome.message })
    .where(and(eq(refundDisbursements.id, leg.id), eq(refundDisbursements.status, 'processing'), sql`${refundDisbursements.gatewayRef} IS NULL`));
  return 'indeterminate';
}

/** processing|pending → succeeded. Idempotent: a leg that is already final is left alone. */
export async function markLegSucceeded(
  database: DbOrTx,
  disbursementId: string,
  gatewayRef: string,
  at: Date,
): Promise<boolean> {
  return inTransaction(database, async (tx) => {
    const [won] = await tx
      .update(refundDisbursements)
      .set({ status: 'succeeded', gatewayRef, settledAt: at, failureCode: null, failureMessage: null })
      .where(and(eq(refundDisbursements.id, disbursementId), inArray(refundDisbursements.status, ['pending', 'processing'])))
      .returning({ refundId: refundDisbursements.refundId });
    if (!won) return false;
    await rollUpRefundStatus(tx, won.refundId);
    return true;
  });
}

/**
 * Fail a leg and chain a successor. The ONE implementation behind every way a leg fails: a
 * definitive gateway refusal, the gateway's own `refund.failed` webhook, and an admin force-fail.
 *
 * Guards (so no path can pay twice):
 *   - a leg that already `succeeded` through the gateway is failed only when the gateway CONFIRMS it
 *     bounced (`gatewayConfirmed`), never on an admin's say-so;
 *   - a leg already `failed` is a 409 (a replayed webhook is a clean no-op, nothing is stamped over);
 *   - the status flip is a compare-and-swap, so two failers cannot both create a successor.
 * The successor is `pending` and carries the chain (`previousDisbursementId`); it is not queued.
 */
export async function failTenderLeg(
  tx: Tx,
  input: {
    disbursementId: string;
    reason: string;
    failureCode?: string;
    actor: { type: ActorType; id: string };
    /** The gateway itself reported the refund as failed — the only licence to fail a succeeded leg. */
    gatewayConfirmed: boolean;
  },
): Promise<{ refundId: string; retryDisbursementId: string }> {
  const d = await tx.query.refundDisbursements.findFirst({
    where: eq(refundDisbursements.id, input.disbursementId),
    with: { refund: { with: { order: true } } },
  });
  if (!d) throw new AppError(404, ErrorCode.DisbursementNotFound, 'Disbursement not found');
  if (d.status === 'failed') {
    throw new AppError(409, ErrorCode.DisbursementAlreadyTerminal, 'Disbursement is already failed');
  }
  const gatewaySucceeded = d.status === 'succeeded' && d.destination === 'original_tender';
  if (gatewaySucceeded && !input.gatewayConfirmed) {
    throw new AppError(
      409,
      ErrorCode.DisbursementAlreadyTerminal,
      'This refund already reached the customer through the gateway. It can be failed only when the gateway itself reports it bounced.',
    );
  }

  const [won] = await tx
    .update(refundDisbursements)
    .set({
      status: 'failed',
      settledAt: new Date(),
      settledByActorType: input.actor.type,
      settledByActorId: input.actor.id,
      settlementNote: input.reason,
      failureCode: input.failureCode ?? 'force_failed',
      failureMessage: input.reason,
    })
    .where(and(eq(refundDisbursements.id, d.id), eq(refundDisbursements.status, d.status)))
    .returning({ id: refundDisbursements.id });
  if (!won) throw new AppError(409, ErrorCode.DisbursementAlreadyTerminal, 'Disbursement changed state — retry');

  // A wallet credit that already landed is taken back before the successor re-issues it.
  if (d.destination === 'wallet' && d.status === 'succeeded') {
    await applyWalletDelta(tx, {
      consumerId: d.refund.order.consumerId,
      deltaPaise: -d.amountPaise,
      kind: 'adjustment',
      refOrderId: d.refund.order.id,
      refRefundId: d.refundId,
      note: `Reversal of disbursement ${d.id} (force-fail)`,
      insufficientMessage: 'Wallet balance would go negative on reversal',
    });
  }

  const retryId = newId(IdPrefix.RefundDisbursement);
  await tx.insert(refundDisbursements).values({
    id: retryId,
    refundId: d.refundId,
    destination: d.destination,
    sourcePaymentId: d.sourcePaymentId,
    amountPaise: d.amountPaise,
    status: 'pending',
    gatewayRef: null,
    previousDisbursementId: d.id,
  });
  // The failed leg is superseded by the fresh pending one, so the parent reads 'processing'
  // (or 'partially_disbursed' when a sibling leg already landed), never a stale 'succeeded'.
  await rollUpRefundStatus(tx, d.refundId);
  return { refundId: d.refundId, retryDisbursementId: retryId };
}

/** The payment a leg refunds, for callers that need its gateway ref. */
export async function sourceRefOf(database: DbOrTx, sourcePaymentId: string | null): Promise<string | null> {
  if (!sourcePaymentId) return null;
  const p = await database.query.payments.findFirst({
    where: eq(payments.id, sourcePaymentId),
    columns: { gatewayRef: true },
  });
  return p?.gatewayRef ?? null;
}
