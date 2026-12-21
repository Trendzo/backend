/**
 * What each Razorpay webhook event DOES, separate from the HTTP receiver that authenticates and
 * de-duplicates it (modules/webhooks/razorpay.routes.ts). Handlers either complete or THROW: the
 * receiver turns a throw into a 5xx so Razorpay re-delivers, instead of acknowledging an event
 * whose work was lost. They are idempotent — a re-delivery of a finished event changes nothing.
 *
 *   payment.captured / order.paid → settleGatewayCapture (verified against the payload's amount,
 *                                    currency and status; mismatches are orphaned and refunded)
 *   payment.failed                → failGatewayCheckout
 *   refund.failed                 → fail the matching refund leg and chain a retryable successor
 *   refund.processed              → nothing (the leg was recorded when the gateway accepted it)
 */
import { and, eq, like } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { refundDisbursements } from '@/db/schema/index.js';
import { notifyAllAdmins } from '@/shared/notify-admins.js';
import { toGatewayPayment } from '@/shared/payments/razorpay.js';
import { failGatewayCheckout, settleGatewayCapture } from '@/shared/payments/settle-gateway.js';

export type RzpWebhookPayload = {
  event: string;
  created_at?: number;
  payload?: {
    payment?: {
      entity?: {
        id?: string;
        order_id?: string;
        amount?: number;
        currency?: string;
        status?: string;
        fee?: number | null;
        tax?: number | null;
        created_at?: number;
        error_code?: string | null;
        error_description?: string | null;
      };
    };
    refund?: { entity?: { id?: string; payment_id?: string; status?: string } };
  };
};

/**
 * An event about a refund we cannot match to a leg is retried for this long — the webhook can
 * arrive before our own row records the gateway's refund id — and then acknowledged with an admin
 * alert. Razorpay disables a webhook that fails for 24h, so a permanently unmatched event (a refund
 * raised from the Razorpay dashboard, say) must not be allowed to keep failing.
 */
const UNMATCHED_RETRY_WINDOW_MS = 60 * 60_000;

export async function handleRazorpayEvent(parsed: RzpWebhookPayload): Promise<void> {
  switch (parsed.event) {
    case 'payment.captured':
    case 'order.paid': {
      const p = parsed.payload?.payment?.entity;
      if (!p?.order_id || !p.id || typeof p.amount !== 'number') return;
      const r = await settleGatewayCapture(db, {
        gatewayOrderId: p.order_id,
        // The signed payload carries the facts (amount, currency, status); settle verifies them.
        payment: toGatewayPayment({
          id: p.id,
          order_id: p.order_id,
          amount: p.amount,
          currency: p.currency ?? 'INR',
          status: p.status ?? 'captured',
          fee: p.fee ?? null,
          tax: p.tax ?? null,
          created_at: p.created_at ?? 0,
          error_code: p.error_code ?? null,
          error_description: p.error_description ?? null,
        }),
      });
      if (r.orphans.length > 0) {
        console.error(
          `[razorpay-webhook] capture ${p.id} orphaned: ${r.orphans.map((o) => `${o.paymentId}=${o.reason}`).join(', ')}`,
        );
      }
      return;
    }
    case 'payment.failed': {
      const p = parsed.payload?.payment?.entity;
      if (!p?.order_id) return;
      await failGatewayCheckout(db, {
        gatewayOrderId: p.order_id,
        failureCode: p.error_code ?? 'payment_failed',
        ...(p.error_description ? { failureMessage: p.error_description } : {}),
      });
      return;
    }
    case 'refund.failed': {
      const r = parsed.payload?.refund?.entity;
      if (!r?.id) return;
      /**
       * A refund Razorpay accepted and then failed asynchronously. It goes through the same
       * force-fail path an admin would use: it fails the leg, chains a retryable successor and
       * re-derives the parent status from the legs — so the customer never keeps reading "Refund
       * complete" for money that bounced. Backed by the partial unique on gateway_ref.
       */
      const row = await db.query.refundDisbursements.findFirst({
        where: and(eq(refundDisbursements.gatewayRef, r.id), like(refundDisbursements.gatewayRef, 'rfnd_%')),
        columns: { id: true, refundId: true },
      });
      if (!row) {
        const ageMs = Date.now() - (parsed.created_at ?? Date.now() / 1000) * 1000;
        if (ageMs < UNMATCHED_RETRY_WINDOW_MS) {
          throw new Error(`refund.failed ${r.id} matches no refund leg yet`);
        }
        await notifyAllAdmins({
          kind: 'system',
          title: 'Razorpay refund failed — no matching refund leg',
          body: `Razorpay reported refund ${r.id} as failed, but no refund of ours carries that id.`,
          payload: { gatewayRefundId: r.id },
        }).catch(() => undefined);
        return;
      }
      try {
        const { forceFailDisbursement } = await import('@/shared/refunds/force-fail.js');
        await forceFailDisbursement(db, {
          disbursementId: row.id,
          reason: `razorpay refund.failed ${r.id}`,
          actor: { type: 'system', id: 'razorpay-webhook' },
        });
        await notifyAllAdmins({
          kind: 'system',
          title: 'Gateway refund failed — needs retry',
          body: `Refund ${row.refundId}: Razorpay reported refund ${r.id} as failed`,
          payload: { refundId: row.refundId, disbursementId: row.id, gatewayRefundId: r.id },
        }).catch(() => undefined);
      } catch (err) {
        // A replay of a leg that is already failed is a clean no-op.
        if ((err as { code?: string }).code !== 'disbursement_already_terminal') throw err;
      }
      return;
    }
    default:
      return; // acknowledged, ignored
  }
}
