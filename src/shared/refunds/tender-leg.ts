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
import { and, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { payments, refundDisbursements } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { notifyAllAdmins } from '@/shared/notify-admins.js';
import { probeGatewayRefund, sendGatewayRefund } from '@/shared/payments/gateway-refund.js';
import { isRazorpayPaymentRef } from '@/shared/payments/razorpay.js';
import { rollUpRefundStatus } from '@/shared/refunds/rollup.js';
import { applyWalletDelta } from '@/shared/wallet/apply-delta.js';
import { SYSTEM_ACTOR } from '@/shared/ledger/actor.js';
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

/**
 * Could the gateway be holding money for this leg? True once the leg has been claimed for a send
 * (`attempts` counts every claim, and a claim precedes every send), has a gateway ref, or is past
 * `pending`. Such a leg may be failed only on the gateway's own word (see `failTenderLeg`): a
 * successor has a new key, so its lookup-before-send would not find the original refund and would pay
 * the customer twice.
 */
export function legMayHaveReachedGateway(d: Pick<Leg, 'destination' | 'status' | 'attempts' | 'gatewayRef'>): boolean {
  return (
    d.destination === 'original_tender' &&
    (d.status === 'succeeded' || d.status === 'processing' || d.attempts > 0 || d.gatewayRef !== null)
  );
}

/** A claim young enough that its executor may still be mid-call. */
export function legClaimIsFresh(d: Pick<Leg, 'status' | 'gatewayRef' | 'claimedAt'>): boolean {
  return (
    d.status === 'processing' &&
    d.gatewayRef === null &&
    d.claimedAt !== null &&
    d.claimedAt.getTime() > Date.now() - STALE_CLAIM_MS
  );
}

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
    // Accepted by the gateway and waiting on its webhook: ask the gateway how it ended rather than
    // trusting the webhook to arrive (a lost one would leave the leg 'processing' forever).
    if (now?.status === 'processing' && now.gatewayRef) return syncInFlightLeg(database, leg.id, leg.refundId, now.gatewayRef);
    // Claimed by another executor right now.
    return 'in_flight';
  }

  const outcome = await sendGatewayRefund({
    key: leg.id,
    sourceGatewayRef: sourceRef!,
    amountPaise: leg.amountPaise,
  });

  if (outcome.kind === 'accepted') {
    if (outcome.final) {
      const done = await markLegSucceeded(database, leg.id, outcome.gatewayRef, outcome.at);
      if (!done) await alertPaidOnFailedLeg(database, leg.id, outcome.gatewayRef);
      return 'succeeded';
    }
    // In flight at the gateway: remember its refund id (so the webhook can find the leg) and stay
    // 'processing'. Not succeeded — the customer's money is not back yet.
    const [recorded] = await database
      .update(refundDisbursements)
      .set({ gatewayRef: outcome.gatewayRef })
      .where(and(eq(refundDisbursements.id, leg.id), eq(refundDisbursements.status, 'processing')))
      .returning({ id: refundDisbursements.id });
    // The leg left 'processing' while the gateway was accepting it (failed under our feet): the money
    // is on its way and no longer tracked by this leg.
    if (!recorded) await alertPaidOnFailedLeg(database, leg.id, outcome.gatewayRef);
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
        // The gateway itself refused (or reports the refund failed): nothing is moving.
        gatewayConfirmed: true,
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

/**
 * The gateway holds (or paid) a refund for a leg we no longer treat as live — it was failed and a
 * successor may pay the customer a second time. A human must look; nothing here blocks the successor.
 */
export async function alertPaidOnFailedLeg(database: DbOrTx, legId: string, gatewayRefundId: string): Promise<void> {
  const leg = await database.query.refundDisbursements.findFirst({
    where: eq(refundDisbursements.id, legId),
    columns: { refundId: true, status: true },
  });
  if (!leg || leg.status !== 'failed') return;
  await notifyAllAdmins({
    kind: 'system',
    title: 'Refund paid on a leg we had failed — possible double refund',
    body: `Refund ${leg.refundId}: the gateway holds refund ${gatewayRefundId} for leg ${legId}, which was already failed and re-queued. Check the successor before it is sent.`,
    deepLink: '/admin/refunds',
    payload: { refundId: leg.refundId, disbursementId: legId, gatewayRefundId },
  }).catch(() => undefined);
}

/**
 * A refund the gateway accepted but had not finished: ask it how it ended. `processed` finishes the
 * leg, `failed` fails it (and chains the successor), anything else leaves it for the next look.
 * Never sends anything, so it can run from any number of places (admin retry, the hourly sweep).
 */
export async function syncInFlightLeg(
  database: typeof Db,
  legId: string,
  refundId: string,
  gatewayRef: string,
): Promise<TenderLegOutcome> {
  const probe = await probeGatewayRefund({ key: legId, sourceGatewayRef: null, gatewayRef });
  if (probe.kind !== 'found') return 'processing';
  if (probe.refund.status === 'processed') {
    await markLegSucceeded(database, legId, gatewayRef, new Date());
    return 'succeeded';
  }
  if (probe.refund.status !== 'failed') return 'processing';
  try {
    await database.transaction((tx) =>
      failTenderLeg(tx, {
        disbursementId: legId,
        reason: `gateway reports refund ${gatewayRef} failed`,
        failureCode: 'gateway_refund_failed',
        actor: { type: 'system', id: 'refund-sync' },
        gatewayConfirmed: true,
      }),
    );
  } catch (err) {
    if ((err as { code?: string }).code !== 'disbursement_already_terminal') throw err;
    return 'failed';
  }
  await notifyAllAdmins({
    kind: 'system',
    title: 'Gateway refund failed — needs retry',
    body: `Refund ${refundId}: the gateway reports refund ${gatewayRef} as failed.`,
    payload: { refundId, disbursementId: legId, gatewayRefundId: gatewayRef },
  }).catch(() => undefined);
  return 'failed';
}

/**
 * Settle every leg that is accepted-but-unfinished and has been for a while. The webhook normally
 * finishes these within minutes; this is the net under it for a lost or disabled webhook.
 */
export async function syncInFlightLegs(
  database: typeof Db,
  opts: { olderThanMs?: number; limit?: number } = {},
): Promise<{ checked: number; finished: number }> {
  const cutoff = new Date(Date.now() - (opts.olderThanMs ?? 15 * 60_000));
  const legs = await database
    .select({ id: refundDisbursements.id, refundId: refundDisbursements.refundId, gatewayRef: refundDisbursements.gatewayRef })
    .from(refundDisbursements)
    .where(
      and(
        eq(refundDisbursements.status, 'processing'),
        sql`${refundDisbursements.gatewayRef} IS NOT NULL`,
        // A NULL claim time is a leg that began before claims were stamped; it is as stale as any.
        or(isNull(refundDisbursements.claimedAt), lt(refundDisbursements.claimedAt, cutoff)),
      ),
    )
    .limit(opts.limit ?? 100);
  let finished = 0;
  for (const leg of legs) {
    const outcome = await syncInFlightLeg(database, leg.id, leg.refundId, leg.gatewayRef!);
    if (outcome === 'succeeded' || outcome === 'failed') finished += 1;
  }
  return { checked: legs.length, finished };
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
 *   - a gateway leg that may be holding money (succeeded, processing, or ever claimed for a send) is
 *     failed only when the gateway CONFIRMS it bounced or never existed (`gatewayConfirmed`), never on
 *     an admin's say-so — the successor has a new key and would send the money again;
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
    /**
     * The gateway itself says nothing is moving for this leg (the refund failed, was refused, or does
     * not exist) — the only licence to fail a leg that may have reached it.
     */
    gatewayConfirmed: boolean;
    /**
     * What the confirmation was decided on. If the leg is no longer in that state, the decision is
     * stale — an executor may have started a send since — and nothing is failed.
     */
    observed?: { status: string; attempts: number };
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
  if (input.observed && (input.observed.status !== d.status || input.observed.attempts !== d.attempts)) {
    throw new AppError(409, ErrorCode.DisbursementAlreadyTerminal, 'The refund changed while it was being confirmed with the gateway — check it and try again');
  }
  if (legMayHaveReachedGateway(d) && !input.gatewayConfirmed) {
    throw new AppError(
      409,
      ErrorCode.DisbursementAlreadyTerminal,
      'The gateway may already hold this refund. It can be failed only when the gateway itself reports it failed — use Retry to sync it.',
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
    // `attempts` is part of the check: an executor that claims the leg between the gateway probe and
    // this write bumps it, and that send must not be orphaned by a failure decided on stale facts.
    .where(and(eq(refundDisbursements.id, d.id), eq(refundDisbursements.status, d.status), eq(refundDisbursements.attempts, d.attempts)))
    .returning({ id: refundDisbursements.id });
  if (!won) throw new AppError(409, ErrorCode.DisbursementAlreadyTerminal, 'Disbursement changed state — retry');

  // A wallet credit that already landed is taken back before the successor re-issues it.
  if (d.destination === 'wallet' && d.status === 'succeeded') {
    await applyWalletDelta(tx, {
      consumerId: d.refund.order.consumerId,
      deltaPaise: -d.amountPaise,
      kind: 'adjustment',
      actor: SYSTEM_ACTOR,
      idempotencyKey: `disbursement:${d.id}:reversal`,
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
