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

  registerJobHandler(MoneyJobKind.OrderTaxInvoice, async (job) => {
    const { issueInvoiceForOrder } = await import('@/shared/invoicing/issuance.js');
    await issueInvoiceForOrder({ orderId: job.subjectId, kind: 'tax_invoice' });
  });

  registerJobHandler(MoneyJobKind.OrderCommissionInvoice, async (job) => {
    const { issueCommissionInvoiceForOrder } = await import('@/shared/settlement/commission-invoice.js');
    await issueCommissionInvoiceForOrder({ orderId: job.subjectId });
  });
}
