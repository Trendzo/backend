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

  registerJobHandler(MoneyJobKind.OrderCommissionInvoice, async (job) => {
    const { issueCommissionInvoiceForOrder } = await import('@/shared/settlement/commission-invoice.js');
    await issueCommissionInvoiceForOrder({ orderId: job.subjectId });
  });
}
