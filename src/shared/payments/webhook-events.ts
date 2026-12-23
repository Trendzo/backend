/**
 * What each Razorpay webhook event DOES, separate from the HTTP receiver that authenticates and
 * de-duplicates it (modules/webhooks/razorpay.routes.ts). Handlers either complete or THROW: the
 * receiver turns a throw into a 5xx so Razorpay re-delivers, instead of acknowledging an event
 * whose work was lost. They are idempotent — a re-delivery of a finished event changes nothing.
 *
 *   payment.captured / order.paid → settleGatewayCapture (verified against the payload's amount,
 *                                    currency and status; mismatches are orphaned and refunded)
 *   payment.failed                → failGatewayCheckout
 *   refund.failed / .processed    → the gateway's verdict on a refund leg or an orphan refund
 *                                    (refund-events.ts)
 */
import { db } from '@/db/client.js';
import { handleRefundEvent } from '@/shared/payments/refund-events.js';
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
    refund?: {
      entity?: {
        id?: string;
        payment_id?: string;
        status?: string;
        notes?: Record<string, unknown> | unknown[] | null;
      };
    };
  };
};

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
    case 'refund.failed':
    case 'refund.processed': {
      const r = parsed.payload?.refund?.entity;
      if (!r?.id) return;
      const notes = r.notes && !Array.isArray(r.notes) ? r.notes : {};
      const noteKey = typeof notes.disbursementId === 'string' ? notes.disbursementId : null;
      await handleRefundEvent({
        outcome: parsed.event === 'refund.failed' ? 'failed' : 'processed',
        refundId: r.id,
        noteKey,
        ageMs: Date.now() - (parsed.created_at ?? Date.now() / 1000) * 1000,
      });
      return;
    }
    default:
      return; // acknowledged, ignored
  }
}
