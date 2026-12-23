/**
 * Consumer-facing invoice + credit-note issuance.
 *
 * Tax invoice: issued once per order on delivery, dated by the delivery. Idempotent.
 * Supplementary: issued per held item resolved to consumer-kept (redelivered or collected).
 * Credit note: issued per refund that succeeds.
 *
 * Invoices are written by `insertInvoice` (number + header + lines + the PDF job, in one transaction).
 */
import { invoiceParty } from '@/shared/store/seller-identity.js';
import { documentPdfUrl } from './document-url.js';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@/db/client.js';
import {
  creditNotes,
  heldItems as heldItemsTable,
  invoiceLines,
  invoices,
  orderItems as orderItemsTable,
  orders as ordersTable,
  refunds as refundsTable,
  retailerStores as retailerStoresTable,
} from '@/db/schema/index.js';
import { inTransaction, type DbOrTx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { insertInvoice } from './insert-invoice.js';
import { insertCreditNote } from './credit-note.js';
import { ensureInvoiceLines } from './ensure-lines.js';
import { DocumentSeries } from './numbering.js';
import { orderItemInvoiceLine, orderItemPlatformFundedPaise } from './order-lines.js';

type Kind = 'tax_invoice' | 'supplementary_invoice';

export type IssueInvoiceResult = {
  invoiceId: string;
  invoiceNumber: string;
  alreadyExisted: boolean;
  pdfUrl: string | null;
};

/**
 * Issue a tax invoice (or a supplementary one for a held item) for an order. Idempotent: the database
 * allows one tax invoice per order and one invoice per held item. The invoice is dated by the delivery,
 * not by when this job runs, and its PDF is drawn later by the outbox from the rows written here.
 */
export async function issueInvoiceForOrder(input: {
  orderId: string;
  kind?: Kind;
  /** For supplementary only: the held-item this supplementary covers. */
  heldItemId?: string;
  /** Join the caller's transaction (an admin action writes its audit row in the same one). */
  tx?: DbOrTx;
}): Promise<IssueInvoiceResult> {
  const kind: Kind = input.kind ?? 'tax_invoice';
  if (kind === 'supplementary_invoice' && !input.heldItemId) {
    throw new AppError(422, ErrorCode.ValidationError, 'heldItemId required for supplementary invoice');
  }

  return await inTransaction(input.tx ?? db, async (tx) => {
    const existing =
      kind === 'tax_invoice'
        ? await tx.query.invoices.findFirst({
            where: and(eq(invoices.orderId, input.orderId), eq(invoices.kind, 'tax_invoice')),
          })
        : await tx.query.invoices.findFirst({ where: eq(invoices.heldItemId, input.heldItemId!) });
    if (existing) {
      return {
        invoiceId: existing.id,
        invoiceNumber: existing.invoiceNumber,
        alreadyExisted: true,
        pdfUrl: await documentPdfUrl(existing),
      };
    }

    const order = await tx.query.orders.findFirst({ where: eq(ordersTable.id, input.orderId) });
    if (!order) throw new AppError(404, ErrorCode.OrderNotFound, 'Order not found');
    const store = await tx.query.retailerStores.findFirst({ where: eq(retailerStoresTable.id, order.storeId) });
    if (!store) throw new AppError(404, ErrorCode.NotFound, 'Store not found');

    // Nothing is invoiced before it is supplied: the document is dated by the delivery.
    if (!order.deliveredAt) {
      throw new AppError(409, ErrorCode.InvalidState, 'An order is invoiced only once it has been delivered');
    }

    let lineRows: (typeof orderItemsTable.$inferSelect)[];
    if (kind === 'tax_invoice') {
      lineRows = await tx
        .select()
        .from(orderItemsTable)
        .where(eq(orderItemsTable.orderId, input.orderId))
        .orderBy(orderItemsTable.id);
    } else {
      const heldRow = await tx.query.heldItems.findFirst({
        where: eq(heldItemsTable.id, input.heldItemId!),
        with: { return: { with: { orderItem: true } } },
      });
      if (!heldRow) throw new AppError(404, ErrorCode.HeldItemNotFound, 'Held item not found');
      lineRows = [heldRow.return.orderItem];
    }
    if (kind === 'supplementary_invoice') {
      // An item already on an invoice is never invoiced twice: that would count its GST twice.
      const covered = await tx
        .select({ invoiceId: invoiceLines.invoiceId, orderItemId: invoiceLines.orderItemId })
        .from(invoiceLines)
        .innerJoin(invoices, eq(invoices.id, invoiceLines.invoiceId))
        .where(and(inArray(invoiceLines.orderItemId, lineRows.map((l) => l.id)), inArray(invoices.kind, ['tax_invoice', 'supplementary_invoice'])));
      const coveredIds = new Set(covered.map((c) => c.orderItemId));
      lineRows = lineRows.filter((l) => !coveredIds.has(l.id));
      if (lineRows.length === 0 && covered[0]) {
        const onInvoice = (await tx.query.invoices.findFirst({ where: eq(invoices.id, covered[0].invoiceId) }))!;
        return {
          invoiceId: onInvoice.id,
          invoiceNumber: onInvoice.invoiceNumber,
          alreadyExisted: true,
          pdfUrl: await documentPdfUrl(onInvoice),
        };
      }
    }
    if (lineRows.length === 0) throw new AppError(409, ErrorCode.InvalidState, 'No items to invoice');

    const { invoiceId, invoiceNumber } = await insertInvoice(tx, {
      kind,
      series: kind === 'tax_invoice' ? DocumentSeries.taxInvoice : DocumentSeries.supplementaryInvoice,
      issuedAt: kind === 'tax_invoice' && order.deliveredAt ? order.deliveredAt : new Date(),
      legalEntityId: store.legalEntityId,
      storeId: store.id,
      source: { orderId: order.id },
      heldItemId: kind === 'supplementary_invoice' ? input.heldItemId! : null,
      seller: invoiceParty(store),
      recipient: {
        name: order.consumerNameSnap,
        address: buildBillingAddress(order),
        gstin: order.buyerGstin,
        // Across states the supply is made where the order was delivered.
        ...(order.addressStateCodeSnap ? { stateCode: order.addressStateCodeSnap } : {}),
      },
      taxSplitKind: order.taxSplitKind,
      lines: lineRows.map((li) => orderItemInvoiceLine(order, li)),
      platformFundedPaise: lineRows.reduce((s, li) => s + orderItemPlatformFundedPaise(order, li), 0),
      tcsRateBpSnap: order.tcsRateBpSnap,
    });
    return { invoiceId, invoiceNumber, alreadyExisted: false, pdfUrl: null };
  });
}

export type IssueCreditNoteResult = {
  creditNoteId: string;
  creditNoteNumber: string;
  alreadyExisted: boolean;
  pdfUrl: string | null;
};

/**
 * Issue the credit note for an accepted refund: it reverses the invoice lines of the refunded items, in
 * full, and is dated when the refund was accepted. Idempotent per refund (UNIQUE(refund_id)).
 * Returns null when the refund reverses no supply (a goodwill refund with no item lines): there is no
 * tax to reverse, so there is no credit note.
 */
export async function issueCreditNoteForRefund(input: {
  refundId: string;
  reason: string;
  tx?: DbOrTx;
}): Promise<IssueCreditNoteResult | null> {
  return await inTransaction(input.tx ?? db, async (tx) => {
    const existing = await tx.query.creditNotes.findFirst({ where: eq(creditNotes.refundId, input.refundId) });
    if (existing) {
      return {
        creditNoteId: existing.id,
        creditNoteNumber: existing.creditNoteNumber,
        alreadyExisted: true,
        pdfUrl: await documentPdfUrl(existing),
      };
    }

    const refund = await tx.query.refunds.findFirst({
      where: eq(refundsTable.id, input.refundId),
      with: { lines: true },
    });
    if (!refund) throw new AppError(404, ErrorCode.RefundNotFound, 'Refund not found');
    if (refund.lines.length === 0) return null;

    // Parent tax invoice for the order — must exist.
    const parent = await tx.query.invoices.findFirst({
      where: and(eq(invoices.orderId, refund.orderId), eq(invoices.kind, 'tax_invoice')),
    });
    if (!parent) {
      throw new AppError(
        409,
        ErrorCode.InvalidState,
        'Cannot issue credit note: parent tax invoice not yet issued for this order',
      );
    }
    const lines = await ensureInvoiceLines(tx, parent);
    const lineByItem = new Map(lines.filter((l) => l.orderItemId).map((l) => [l.orderItemId!, l]));
    const picks = refund.lines.map((rl) => {
      const line = lineByItem.get(rl.orderItemId);
      if (!line) throw new AppError(409, ErrorCode.InvalidState, 'A refunded item is not on the invoice');
      return { invoiceLineId: line.id, qty: line.qty };
    });
    const note = await insertCreditNote(tx, {
      parentInvoiceId: parent.id,
      refundId: refund.id,
      reason: input.reason,
      issuedAt: refund.createdAt,
      picks,
    });
    return { ...note, alreadyExisted: false, pdfUrl: null };
  });
}

function buildBillingAddress(order: typeof ordersTable.$inferSelect): string {
  const parts = [
    order.addressLine1Snap,
    order.addressLine2Snap,
    order.addressCitySnap,
    order.addressPincodeSnap,
    order.addressStateCodeSnap,
  ].filter((p): p is string => Boolean(p && p.length));
  if (parts.length === 0) {
    // Pickup orders may lack address. Fall back to consumer's name + a tag.
    return `${order.consumerNameSnap} — in-store pickup`;
  }
  return parts.join(', ');
}


