/**
 * The gateway's own word on a refund we sent: `refund.processed` (the money reached the customer)
 * or `refund.failed` (it bounced). The subject is either a refund LEG (`refund_disbursements`) or an
 * orphaned capture (`gateway_capture_orphans`); both are found by the refund id the gateway reports
 * OR by the key we stamped in the refund's notes (`notes.disbursementId` = our leg / orphan id), so an
 * event that beats our own write of the refund id still resolves.
 *
 * Handlers are idempotent and either complete or THROW (the receiver answers 5xx and the gateway
 * re-delivers). An event we cannot match is retried for a while — it can arrive before our row records
 * the refund id — and then acknowledged with an admin alert, because Razorpay disables a webhook that
 * keeps failing.
 */
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { gatewayCaptureOrphans, refundDisbursements } from '@/db/schema/index.js';
import { notifyAllAdmins } from '@/shared/notify-admins.js';
import { orphanIdFromRefundKey } from '@/shared/payments/orphan-capture.js';
import { alertPaidOnFailedLeg, failTenderLeg, markLegSucceeded } from '@/shared/refunds/tender-leg.js';

export type RefundEvent = {
  outcome: 'processed' | 'failed';
  /** The gateway's refund id (`rfnd_…`). */
  refundId: string;
  /** Our key from `notes.disbursementId`, when the gateway echoed it. */
  noteKey: string | null;
  /** How long ago the gateway raised the event. */
  ageMs: number;
};

const UNMATCHED_RETRY_WINDOW_MS = 60 * 60_000;

export async function handleRefundEvent(event: RefundEvent): Promise<void> {
  const keys = event.noteKey ? [event.noteKey] : [];
  // An orphan's refund key may carry a generation suffix; its row is found by the bare id.
  const orphanKeys = keys.map(orphanIdFromRefundKey);

  const [leg] = await db
    .select({ id: refundDisbursements.id, refundId: refundDisbursements.refundId, status: refundDisbursements.status })
    .from(refundDisbursements)
    .where(
      or(
        eq(refundDisbursements.gatewayRef, event.refundId),
        keys.length > 0 ? inArray(refundDisbursements.id, keys) : undefined,
      ),
    )
    .limit(1);

  if (leg) {
    if (event.outcome === 'processed') {
      const done = await markLegSucceeded(db, leg.id, event.refundId, new Date());
      // The gateway paid a refund we had already failed: a successor leg exists (or was paid), so the
      // customer may now be refunded twice. A human must look.
      if (!done && leg.status === 'failed') await alertPaidOnFailedLeg(db, leg.id, event.refundId);
      return;
    }
    try {
      await db.transaction((tx) =>
        failTenderLeg(tx, {
          disbursementId: leg.id,
          reason: `razorpay refund.failed ${event.refundId}`,
          failureCode: 'gateway_refund_failed',
          actor: { type: 'system', id: 'razorpay-webhook' },
          gatewayConfirmed: true,
        }),
      );
    } catch (err) {
      // A replay for a leg that is already failed is a clean no-op.
      if ((err as { code?: string }).code === 'disbursement_already_terminal') return;
      throw err;
    }
    await notifyAllAdmins({
      kind: 'system',
      title: 'Gateway refund failed — needs retry',
      body: `Refund ${leg.refundId}: Razorpay reported refund ${event.refundId} as failed.`,
      payload: { refundId: leg.refundId, disbursementId: leg.id, gatewayRefundId: event.refundId },
    }).catch(() => undefined);
    return;
  }

  const [orphan] = await db
    .select({
      id: gatewayCaptureOrphans.id,
      status: gatewayCaptureOrphans.status,
      amountPaise: gatewayCaptureOrphans.amountPaise,
      gatewayPaymentId: gatewayCaptureOrphans.gatewayPaymentId,
    })
    .from(gatewayCaptureOrphans)
    .where(
      or(
        eq(gatewayCaptureOrphans.gatewayRefundRef, event.refundId),
        orphanKeys.length > 0 ? inArray(gatewayCaptureOrphans.id, orphanKeys) : undefined,
      ),
    )
    .limit(1);

  if (orphan) {
    if (event.outcome === 'processed') {
      const [done] = await db
        .update(gatewayCaptureOrphans)
        .set({ status: 'refunded', gatewayRefundRef: event.refundId, resolvedAt: new Date(), failureMessage: null })
        .where(and(eq(gatewayCaptureOrphans.id, orphan.id), inArray(gatewayCaptureOrphans.status, ['open', 'refund_initiated', 'refund_failed'])))
        .returning({ id: gatewayCaptureOrphans.id });
      // An admin closed it by hand, then the gateway paid it anyway: the customer is refunded and a
      // manual resolution may have refunded them again elsewhere.
      if (!done && orphan.status === 'resolved_manually') {
        await notifyAllAdmins({
          kind: 'system',
          title: 'Orphan refund paid after it was resolved by hand',
          body: `Razorpay processed refund ${event.refundId} for ${orphan.gatewayPaymentId}, which an admin had already resolved manually. Check it was not refunded twice.`,
          deepLink: '/admin/payment-reconciliation',
          payload: { orphanId: orphan.id, gatewayRefundId: event.refundId },
        }).catch(() => undefined);
      }
      return;
    }
    // Failed (including one we had marked refunded, then bounced): back on the desk. A row an admin
    // already resolved by hand is left alone.
    const [moved] = await db
      .update(gatewayCaptureOrphans)
      .set({
        status: 'refund_failed',
        resolvedAt: null,
        failureMessage: `razorpay refund.failed ${event.refundId}`,
        refundGeneration: sql`${gatewayCaptureOrphans.refundGeneration} + 1`,
      })
      .where(
        and(
          eq(gatewayCaptureOrphans.id, orphan.id),
          inArray(gatewayCaptureOrphans.status, ['refund_initiated', 'refunded']),
          isNull(gatewayCaptureOrphans.resolvedByAdminId),
        ),
      )
      .returning({ id: gatewayCaptureOrphans.id });
    if (moved) {
      await notifyAllAdmins({
        kind: 'system',
        title: 'Orphan refund failed — needs retry',
        body: `The refund of ₹${(orphan.amountPaise / 100).toFixed(2)} for ${orphan.gatewayPaymentId} bounced.`,
        deepLink: '/admin/payment-reconciliation',
        payload: { orphanId: orphan.id, gatewayRefundId: event.refundId },
      }).catch(() => undefined);
    }
    return;
  }

  if (event.ageMs < UNMATCHED_RETRY_WINDOW_MS) {
    throw new Error(`refund.${event.outcome} ${event.refundId} matches no refund yet`);
  }
  await notifyAllAdmins({
    kind: 'system',
    title: `Razorpay refund ${event.outcome} — no matching refund`,
    body: `Razorpay reported refund ${event.refundId} as ${event.outcome}, but nothing of ours carries that id (a refund raised from the dashboard?).`,
    payload: { gatewayRefundId: event.refundId },
  }).catch(() => undefined);
}
