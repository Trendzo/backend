/**
 * The handlers behind every outbox job kind. Each is idempotent (the outbox is at-least-once)
 * and resolves its work from the job's subject id, never from a stale snapshot in the payload.
 *
 * Heavy modules are imported lazily so merely registering handlers (at boot, and in every
 * test file) does not pull the PDF and invoicing stack into the process.
 */
import { registerJobHandler } from './outbox.js';
import { MoneyJobKind } from './kinds.js';

let registered = false;

/** Register every handler once. Safe to call from several entry points (worker boot, tests). */
export function registerMoneyJobHandlers(): void {
  if (registered) return;
  registered = true;

  registerJobHandler(MoneyJobKind.OrderLoyaltyGrant, async (job) => {
    const { grantLoyaltyOnDelivery } = await import('@/shared/loyalty/grant.js');
    await grantLoyaltyOnDelivery(job.subjectId);
  });

  registerJobHandler(MoneyJobKind.OrderReferralReward, async (job) => {
    const { rewardReferralOnClose } = await import('@/shared/referrals/reward-referral.js');
    await rewardReferralOnClose(job.subjectId);
  });

  registerJobHandler(MoneyJobKind.OrderTaxInvoice, async (job) => {
    const { issueInvoiceForOrder } = await import('@/shared/invoicing/issuance.js');
    await issueInvoiceForOrder({ orderId: job.subjectId, kind: 'tax_invoice' });
  });

  registerJobHandler(MoneyJobKind.HeldItemSupplementaryInvoice, async (job) => {
    const orderId = (job.payload as { orderId?: string } | null)?.orderId;
    if (!orderId) throw new Error(`held item ${job.subjectId}: job has no order id`);
    const { issueInvoiceForOrder } = await import('@/shared/invoicing/issuance.js');
    await issueInvoiceForOrder({ orderId, kind: 'supplementary_invoice', heldItemId: job.subjectId });
  });

  registerJobHandler(MoneyJobKind.DocumentRender, async (job) => {
    // The subject is the document's id; its prefix says which kind of document to draw.
    const { renderInvoiceDocument, renderCreditNoteDocument } = await import('@/shared/invoicing/render.js');
    if (job.subjectId.startsWith('inv_')) await renderInvoiceDocument(job.subjectId);
    else if (job.subjectId.startsWith('cn_')) await renderCreditNoteDocument(job.subjectId);
  });

  registerJobHandler(MoneyJobKind.OrderCodShortfall, async (job) => {
    const { notifyAllAdmins } = await import('@/shared/notify-admins.js');
    const p = (job.payload ?? {}) as { shortfallPaise?: number; duePaise?: number };
    await notifyAllAdmins({
      kind: 'system',
      title: 'COD collected less than due',
      body: `Order ${job.subjectId}: ₹${((p.shortfallPaise ?? 0) / 100).toFixed(2)} short of ₹${((p.duePaise ?? 0) / 100).toFixed(2)}. See the driver cash ledger.`,
      payload: { orderId: job.subjectId, shortfallPaise: p.shortfallPaise ?? 0 },
    });
  });

  registerJobHandler(MoneyJobKind.RefundTenderLeg, async (job) => {
    const { settleTenderLeg } = await import('@/shared/refunds/tender-leg.js');
    const { db } = await import('@/db/client.js');
    const outcome = await settleTenderLeg(db, job.subjectId);
    // The gateway did not say yes or no. Throwing is what makes the outbox retry with backoff;
    // the leg was released, and the retry looks the refund up before sending anything.
    if (outcome === 'indeterminate') throw new Error(`refund leg ${job.subjectId}: gateway outcome unknown`);
  });

  registerJobHandler(MoneyJobKind.OrphanRefund, async (job) => {
    const { attemptOrphanRefund } = await import('@/shared/payments/orphan-capture.js');
    const { db } = await import('@/db/client.js');
    const outcome = await attemptOrphanRefund(db, job.subjectId);
    if (outcome === 'indeterminate') throw new Error(`orphan ${job.subjectId}: gateway outcome unknown`);
  });

  registerJobHandler(MoneyJobKind.RefundLoyaltyCreditBack, async (job) => {
    const { creditBackOnRefund } = await import('@/shared/loyalty/grant.js');
    const p = (job.payload ?? {}) as {
      orderId: string;
      pointsRedeemedClawbackPaise: number;
      refundedLinesTotalPaise: number;
    };
    await creditBackOnRefund({ ...p, refundId: job.subjectId });
  });

  registerJobHandler(MoneyJobKind.RefundCreditNote, async (job) => {
    const { issueCreditNoteForRefund } = await import('@/shared/invoicing/issuance.js');
    const { db } = await import('@/db/client.js');
    const { and, eq } = await import('drizzle-orm');
    const { invoices, refunds } = await import('@/db/schema/index.js');
    const p = (job.payload ?? {}) as { reason?: string };
    const refund = await db.query.refunds.findFirst({
      where: eq(refunds.id, job.subjectId),
      columns: { orderId: true },
      with: { order: { columns: { deliveredAt: true } } },
    });
    if (!refund) return;
    // A credit note reverses an invoice. An order that was never delivered was never invoiced, so a
    // refund on it (a cancellation) owes none. One that WAS delivered but whose invoice job has not
    // run yet falls through and throws, so the outbox retries after the invoice exists.
    const invoice = await db.query.invoices.findFirst({
      where: and(eq(invoices.orderId, refund.orderId), eq(invoices.kind, 'tax_invoice')),
      columns: { id: true },
    });
    if (!invoice && !refund.order.deliveredAt) return;
    await issueCreditNoteForRefund({ refundId: job.subjectId, reason: p.reason ?? 'Refund' });
  });

  registerJobHandler(MoneyJobKind.RefundConsumerNotify, async (job) => {
    const { notifyConsumer } = await import('@/shared/notify-consumer.js');
    const p = (job.payload ?? {}) as {
      consumerId: string;
      orderId: string;
      totalRefundPaise: number;
      toWalletOnly: boolean;
    };
    await notifyConsumer({
      consumerId: p.consumerId,
      kind: 'refund',
      title: 'Refund initiated',
      body: `₹${(p.totalRefundPaise / 100).toFixed(2)} is on its way back to your ${p.toWalletOnly ? 'wallet' : 'original payment method'}.`,
      deepLink: `/orders/${p.orderId}`,
      payload: { orderId: p.orderId, refundId: job.subjectId, totalRefundPaise: p.totalRefundPaise },
    });
  });

  registerJobHandler(MoneyJobKind.PayoutCommissionInvoice, async (job) => {
    const { issueCommissionInvoiceForPayout } = await import('@/shared/settlement/commission-invoice.js');
    await issueCommissionInvoiceForPayout({ payoutId: job.subjectId });
  });

  registerJobHandler(MoneyJobKind.CommissionCredit, async (job) => {
    const { reconcileCommissionCreditForRefund } = await import('@/shared/settlement/commission-invoice.js');
    await reconcileCommissionCreditForRefund(job.subjectId);
  });
}
