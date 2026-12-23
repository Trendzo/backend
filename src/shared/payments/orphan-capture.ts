/**
 * Record — and refund — a captured payment that no order can accept.
 *
 * The gateway can hand us a capture with nowhere to go: the abandonment sweep already cancelled and
 * refunded the order, the consumer paid twice, the row was superseded by a retry, the amount did not
 * match, the gateway order is not ours at all. Each such capture is an ORPHAN, recorded once per
 * (capture, payment row) and refunded through the outbox — the same executor, lookup-before-send
 * and state machine as an order refund, so a re-drive can never pay it back twice.
 *
 * Deliberately NOT modelled as a `refunds` row: there is no order-level refund to attach it to, and
 * inventing one would corrupt `alreadyRefundedPaise` in the refund basis and silently block a
 * legitimate future refund on that order.
 *
 *     open ──claim──▶ refund_initiated ──accepted+final──▶ refunded
 *       ▲                  │   └─accepted, in flight─▶ (stays refund_initiated, ref recorded;
 *       │                  │                          refund.processed finishes it)
 *       └─indeterminate────┤
 *                          └─rejected / refund.failed─▶ refund_failed  (admin desk: retry / resolve)
 */
import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { gatewayCaptureOrphans } from '@/db/schema/index.js';
import { inTransaction, type DbOrTx } from '@/shared/db/executor.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { enqueueJob } from '@/shared/jobs/outbox.js';
import { MoneyJobKind } from '@/shared/jobs/kinds.js';
import { notifyAllAdmins } from '@/shared/notify-admins.js';
import { probeGatewayRefund, sendGatewayRefund } from '@/shared/payments/gateway-refund.js';

export type OrphanReason =
  | 'already_paid'
  | 'order_not_awaiting_payment'
  | 'duplicate_capture'
  | 'superseded_attempt'
  | 'order_terminal'
  | 'amount_mismatch'
  | 'unknown_gateway_order';

const REASON_TEXT: Record<OrphanReason, string> = {
  already_paid: 'the order was already paid by another attempt',
  order_not_awaiting_payment: 'the order is no longer awaiting payment',
  duplicate_capture: 'a different capture is already recorded against this payment row',
  superseded_attempt: 'this payment attempt was superseded by a retry',
  order_terminal: 'the order had already reached a terminal state',
  amount_mismatch: 'the captured amount does not match what the checkout was created for',
  unknown_gateway_order: 'no payment of ours is attached to that gateway order',
};

/**
 * The key an orphan's refund is stamped with at the gateway. Generation 0 is the bare id (what every
 * refund sent before generations existed carries); later generations append `:g<n>`.
 */
export function orphanRefundKey(o: { id: string; refundGeneration: number }): string {
  return o.refundGeneration === 0 ? o.id : `${o.id}:g${o.refundGeneration}`;
}

/** The orphan id inside a refund key we stamped (`<id>` or `<id>:g<n>`). */
export function orphanIdFromRefundKey(key: string): string {
  return key.replace(/:g\d+$/, '');
}

/** A claim older than the outbox's visibility timeout belongs to a dead executor. */
const STALE_CLAIM_MS = 10 * 60_000;

export async function recordOrphanCapture(
  database: DbOrTx,
  input: {
    gatewayOrderId: string;
    gatewayPaymentId: string;
    paymentId?: string | null;
    orderId?: string | null;
    amountPaise: number;
    reason: OrphanReason;
  },
): Promise<{ orphanId: string; created: boolean }> {
  const id = newId(IdPrefix.GatewayCaptureOrphan);
  const orphanKey = `${input.gatewayPaymentId}|${input.paymentId ?? ''}`;

  // The orphan row and its refund job commit together: "recorded but never queued" cannot happen.
  const created = await inTransaction(database, async (tx) => {
    const [inserted] = await tx
      .insert(gatewayCaptureOrphans)
      .values({
        id,
        orphanKey,
        gatewayOrderId: input.gatewayOrderId,
        gatewayPaymentId: input.gatewayPaymentId,
        paymentId: input.paymentId ?? null,
        orderId: input.orderId ?? null,
        amountPaise: input.amountPaise,
        reason: input.reason,
      })
      .onConflictDoNothing({ target: gatewayCaptureOrphans.orphanKey })
      .returning({ id: gatewayCaptureOrphans.id });
    if (!inserted) return null;
    await enqueueJob(tx, { kind: MoneyJobKind.OrphanRefund, subjectId: inserted.id });
    return inserted.id;
  });

  if (!created) {
    const existing = await database.query.gatewayCaptureOrphans.findFirst({
      where: eq(gatewayCaptureOrphans.orphanKey, orphanKey),
      columns: { id: true },
    });
    return { orphanId: existing?.id ?? id, created: false };
  }

  await notifyAllAdmins({
    kind: 'system',
    title: 'Captured payment with nowhere to go',
    body: `₹${(input.amountPaise / 100).toFixed(2)} captured as ${input.gatewayPaymentId} — ${REASON_TEXT[input.reason]}.`,
    deepLink: '/admin/payment-reconciliation',
    payload: {
      orphanId: created,
      gatewayOrderId: input.gatewayOrderId,
      gatewayPaymentId: input.gatewayPaymentId,
      orderId: input.orderId ?? null,
    },
  }).catch(() => undefined);

  return { orphanId: created, created: true };
}

export type OrphanRefundOutcome = 'refunded' | 'in_flight' | 'refund_failed' | 'indeterminate' | 'skipped';

/**
 * Push the money back. Claims the orphan (compare-and-swap), sends once via lookup-before-send,
 * and records the outcome. `indeterminate` releases the claim so the outbox retry can take it.
 */
export async function attemptOrphanRefund(database: typeof Db, orphanId: string): Promise<OrphanRefundOutcome> {
  const [row] = await database
    .update(gatewayCaptureOrphans)
    .set({
      status: 'refund_initiated',
      attempts: sql`${gatewayCaptureOrphans.attempts} + 1`,
      lastAttemptAt: new Date(),
    })
    .where(
      and(
        eq(gatewayCaptureOrphans.id, orphanId),
        isNull(gatewayCaptureOrphans.resolvedAt),
        or(
          eq(gatewayCaptureOrphans.status, 'open'),
          eq(gatewayCaptureOrphans.status, 'refund_failed'),
          // A dead executor's claim — and only one with no gateway refund id (one with an id was
          // accepted and is waiting on the webhook, not on us).
          and(
            eq(gatewayCaptureOrphans.status, 'refund_initiated'),
            isNull(gatewayCaptureOrphans.gatewayRefundRef),
            lt(gatewayCaptureOrphans.lastAttemptAt, new Date(Date.now() - STALE_CLAIM_MS)),
          ),
        ),
      ),
    )
    .returning();
  if (!row) {
    // Not claimable. If the gateway already accepted it and we are only waiting for it to finish,
    // ask how it ended instead of trusting the webhook to arrive.
    const held = await database.query.gatewayCaptureOrphans.findFirst({
      where: eq(gatewayCaptureOrphans.id, orphanId),
      columns: { id: true, status: true, gatewayRefundRef: true, amountPaise: true, gatewayPaymentId: true, refundGeneration: true },
    });
    if (held?.status === 'refund_initiated' && held.gatewayRefundRef) return syncInFlightOrphan(database, held);
    return 'skipped';
  }

  const outcome = await sendGatewayRefund({
    key: orphanRefundKey(row),
    sourceGatewayRef: row.gatewayPaymentId,
    amountPaise: row.amountPaise,
  });

  if (outcome.kind === 'accepted') {
    await database
      .update(gatewayCaptureOrphans)
      .set({
        gatewayRefundRef: outcome.gatewayRef,
        failureMessage: null,
        ...(outcome.final ? { status: 'refunded' as const, resolvedAt: new Date() } : {}),
      })
      .where(eq(gatewayCaptureOrphans.id, row.id));
    return outcome.final ? 'refunded' : 'in_flight';
  }
  if (outcome.kind === 'rejected') {
    await database
      .update(gatewayCaptureOrphans)
      .set({
        status: 'refund_failed',
        failureMessage: outcome.message,
        // Whatever the gateway holds under this key is finished; the next try starts afresh.
        refundGeneration: sql`${gatewayCaptureOrphans.refundGeneration} + 1`,
      })
      .where(eq(gatewayCaptureOrphans.id, row.id));
    return 'refund_failed';
  }
  await database
    .update(gatewayCaptureOrphans)
    .set({ status: 'open', failureMessage: outcome.message })
    .where(and(eq(gatewayCaptureOrphans.id, row.id), eq(gatewayCaptureOrphans.status, 'refund_initiated')));
  return 'indeterminate';
}

type HeldOrphan = {
  id: string;
  gatewayRefundRef: string | null;
  amountPaise: number;
  gatewayPaymentId: string;
  refundGeneration: number;
};

/**
 * An orphan refund the gateway accepted but had not finished: ask how it ended. Never sends.
 * `processed` → refunded; `failed` → back on the desk as `refund_failed`; otherwise left as it is.
 */
export async function syncInFlightOrphan(
  database: typeof Db,
  orphan: HeldOrphan,
): Promise<'refunded' | 'in_flight' | 'refund_failed'> {
  const probe = await probeGatewayRefund({ key: orphanRefundKey(orphan), sourceGatewayRef: null, gatewayRef: orphan.gatewayRefundRef });
  if (probe.kind !== 'found') return 'in_flight';
  if (probe.refund.status === 'processed') {
    await database
      .update(gatewayCaptureOrphans)
      .set({ status: 'refunded', resolvedAt: new Date(), failureMessage: null })
      .where(and(eq(gatewayCaptureOrphans.id, orphan.id), eq(gatewayCaptureOrphans.status, 'refund_initiated')));
    return 'refunded';
  }
  if (probe.refund.status !== 'failed') return 'in_flight';
  const [moved] = await database
    .update(gatewayCaptureOrphans)
    .set({
      status: 'refund_failed',
      failureMessage: `gateway reports refund ${orphan.gatewayRefundRef} failed`,
      refundGeneration: sql`${gatewayCaptureOrphans.refundGeneration} + 1`,
    })
    .where(and(eq(gatewayCaptureOrphans.id, orphan.id), eq(gatewayCaptureOrphans.status, 'refund_initiated')))
    .returning({ id: gatewayCaptureOrphans.id });
  if (moved) {
    await notifyAllAdmins({
      kind: 'system',
      title: 'Orphan refund failed — needs retry',
      body: `The refund of ₹${(orphan.amountPaise / 100).toFixed(2)} for ${orphan.gatewayPaymentId} bounced.`,
      deepLink: '/admin/payment-reconciliation',
      payload: { orphanId: orphan.id, gatewayRefundId: orphan.gatewayRefundRef },
    }).catch(() => undefined);
  }
  return 'refund_failed';
}

/** The net under a lost webhook: settle every orphan refund that has been in flight for a while. */
export async function syncInFlightOrphans(
  database: typeof Db,
  opts: { olderThanMs?: number; limit?: number } = {},
): Promise<{ checked: number; finished: number }> {
  const cutoff = new Date(Date.now() - (opts.olderThanMs ?? 15 * 60_000));
  const rows = await database
    .select({
      id: gatewayCaptureOrphans.id,
      gatewayRefundRef: gatewayCaptureOrphans.gatewayRefundRef,
      amountPaise: gatewayCaptureOrphans.amountPaise,
      gatewayPaymentId: gatewayCaptureOrphans.gatewayPaymentId,
      refundGeneration: gatewayCaptureOrphans.refundGeneration,
    })
    .from(gatewayCaptureOrphans)
    .where(
      and(
        eq(gatewayCaptureOrphans.status, 'refund_initiated'),
        sql`${gatewayCaptureOrphans.gatewayRefundRef} IS NOT NULL`,
        lt(gatewayCaptureOrphans.lastAttemptAt, cutoff),
      ),
    )
    .limit(opts.limit ?? 100);
  let finished = 0;
  for (const row of rows) {
    const outcome = await syncInFlightOrphan(database, row);
    if (outcome !== 'in_flight') finished += 1;
  }
  return { checked: rows.length, finished };
}
