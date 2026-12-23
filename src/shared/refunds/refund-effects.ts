/**
 * Everything a refund sets in motion once it exists, queued in the SAME transaction that created
 * the refund so "refunded but the follow-up was never scheduled" cannot happen:
 *
 *   refund.tender_leg            send the non-wallet leg to its rail (or park it on the payout desk)
 *   refund.loyalty_credit_back   restore redeemed points / claw back earned points
 *   refund.credit_note           reverse the tax invoice
 *   refund.consumer_notify       tell the customer (cancellation refunds only)
 *
 * The outbox is the only executor. These used to run after the commit with their errors swallowed
 * and a lifecycle sweep as the retrier, which meant two things could drive the same refund.
 */
import type { Tx } from '@/shared/db/executor.js';
import { enqueueJob } from '@/shared/jobs/outbox.js';
import { MoneyJobKind } from '@/shared/jobs/kinds.js';

export type RefundEffects = {
  refundId: string;
  orderId: string;
  reason: string;
  /** The leg that still needs its rail (original_tender / manual_payout), if any. */
  tenderDisbursementId: string | null;
  pointsRedeemedClawbackPaise: number;
  refundedLinesTotalPaise: number;
  /** Set for cancellation refunds: the customer is told. */
  notify?: { consumerId: string; totalRefundPaise: number; toWalletOnly: boolean };
};

export async function queueRefundEffects(tx: Tx, e: RefundEffects): Promise<void> {
  if (e.tenderDisbursementId) {
    await enqueueJob(tx, { kind: MoneyJobKind.RefundTenderLeg, subjectId: e.tenderDisbursementId });
  }
  await enqueueJob(tx, {
    kind: MoneyJobKind.RefundLoyaltyCreditBack,
    subjectId: e.refundId,
    payload: {
      orderId: e.orderId,
      pointsRedeemedClawbackPaise: e.pointsRedeemedClawbackPaise,
      refundedLinesTotalPaise: e.refundedLinesTotalPaise,
    },
  });
  await enqueueJob(tx, { kind: MoneyJobKind.RefundCreditNote, subjectId: e.refundId, payload: { reason: e.reason } });
  if (e.notify) {
    await enqueueJob(tx, {
      kind: MoneyJobKind.RefundConsumerNotify,
      subjectId: e.refundId,
      payload: { ...e.notify, orderId: e.orderId },
    });
  }
}
