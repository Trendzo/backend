/**
 * Consumer-facing invoice + credit-note issuance.
 *
 * Tax invoice: issued once per order on delivery, dated by the delivery. Idempotent.
 * Supplementary: issued per held item resolved to consumer-kept (redelivered or collected).
 * Credit note: issued per refund that succeeds.
 *
 * Invoices are written by `insertInvoice` (number + header + lines + the PDF job, in one transaction).
 */
import { documentPdfLocation, documentPdfUrl } from './document-url.js';
import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client.js';
import {
  creditNotes,
  heldItems as heldItemsTable,
  invoices,
  orderItems as orderItemsTable,
  orders as ordersTable,
  refunds as refundsTable,
  retailerStores as retailerStoresTable,
} from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { newId } from '@/shared/ids.js';
import { isStorageConfigured, uploadObject } from '@/shared/storage/index.js';
import { insertInvoice } from './insert-invoice.js';
import { DocumentSeries, nextDocumentNumber } from './numbering.js';
import { orderItemInvoiceLine, orderItemPlatformFundedPaise } from './order-lines.js';
import { renderInvoicePdf } from './pdf.js';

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
}): Promise<IssueInvoiceResult> {
  const kind: Kind = input.kind ?? 'tax_invoice';
  if (kind === 'supplementary_invoice' && !input.heldItemId) {
    throw new AppError(422, ErrorCode.ValidationError, 'heldItemId required for supplementary invoice');
  }

  return await db.transaction(async (tx) => {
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
    if (lineRows.length === 0) throw new AppError(409, ErrorCode.InvalidState, 'No items to invoice');

    const { invoiceId, invoiceNumber } = await insertInvoice(tx, {
      kind,
      series: kind === 'tax_invoice' ? DocumentSeries.taxInvoice : DocumentSeries.supplementaryInvoice,
      issuedAt: kind === 'tax_invoice' && order.deliveredAt ? order.deliveredAt : new Date(),
      legalEntityId: store.legalEntityId,
      storeId: store.id,
      source: { orderId: order.id },
      heldItemId: kind === 'supplementary_invoice' ? input.heldItemId! : null,
      seller: { name: store.legalName, address: store.address, gstin: store.gstin, stateCode: store.stateCode },
      recipient: { name: order.consumerNameSnap, address: buildBillingAddress(order), gstin: null },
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

/** Issue a credit note against the parent tax invoice for an accepted refund. */
export async function issueCreditNoteForRefund(input: {
  refundId: string;
  reason: string;
}): Promise<IssueCreditNoteResult> {
  return await db.transaction(async (tx) => {
    // Idempotent per refundId.
    const existing = await tx.query.creditNotes.findFirst({
      where: eq(creditNotes.refundId, input.refundId),
    });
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

    const taxReversedPaise = refund.lines.reduce((s, l) => s + l.taxRefundPaise, 0);
    const subtotalReversedPaise = refund.lines.reduce(
      (s, l) =>
        s + l.refundedAmountPaise - l.taxRefundPaise + l.couponClawbackPaise + l.pointsClawbackPaise,
      0,
    );
    // TCS proportional to the share of the parent invoice being reversed.
    const tcsReversedPaise =
      parent.grandTotalPaise > 0
        ? Math.floor((parent.tcsPaise * refund.totalRefundPaise) / parent.grandTotalPaise)
        : 0;
    const grandTotalReversedPaise = refund.totalRefundPaise;

    // Dated when the return/refund was accepted, not when this job runs (Q13).
    const issuedAt = refund.createdAt;
    const series = DocumentSeries.creditNote;
    const { fiscalYear, sequenceNo, number: creditNoteNumber } = await nextDocumentNumber(tx, {
      legalEntityId: parent.legalEntityId,
      series,
      issuedAt,
    });

    const creditNoteId = newId('cn');
    await tx.insert(creditNotes).values({
      id: creditNoteId,
      parentInvoiceId: parent.id,
      refundId: refund.id,
      legalEntityId: parent.legalEntityId,
      fiscalYear,
      series,
      sequenceNo,
      creditNoteNumber,
      calcVersion: 2,
      consumerNameSnap: parent.consumerNameSnap,
      consumerBillingAddressSnap: parent.consumerBillingAddressSnap,
      consumerGstinSnap: parent.consumerGstinSnap,
      reason: input.reason,
      subtotalReversedPaise,
      taxReversedPaise,
      tcsReversedPaise,
      grandTotalReversedPaise,
      pdfUrl: null,
      issuedAt,
    });

    const snapshot = {
      creditNoteId,
      creditNoteNumber,
      parent,
      reason: input.reason,
      subtotalReversedPaise,
      taxReversedPaise,
      tcsReversedPaise,
      grandTotalReversedPaise,
    };
    setImmediate(() => {
      void renderAndUploadCreditNotePdf(snapshot).catch((err) => {
        console.error(
          `[invoicing] PDF render failed for credit note ${creditNoteId}: ${(err as Error).message}`,
        );
      });
    });

    return {
      creditNoteId,
      creditNoteNumber,
      alreadyExisted: false,
      pdfUrl: null,
    };
  });
}

async function renderAndUploadCreditNotePdf(input: {
  creditNoteId: string;
  creditNoteNumber: string;
  parent: typeof invoices.$inferSelect;
  reason: string;
  subtotalReversedPaise: number;
  taxReversedPaise: number;
  tcsReversedPaise: number;
  grandTotalReversedPaise: number;
}): Promise<void> {
  if (!isStorageConfigured()) return;

  const taxSplit = input.parent.taxSplitKind;
  const cgst = taxSplit === 'intra_state' ? Math.floor(input.taxReversedPaise / 2) : 0;
  const sgst = taxSplit === 'intra_state' ? input.taxReversedPaise - cgst : 0;
  const igst = taxSplit === 'inter_state' ? input.taxReversedPaise : 0;

  const buffer = await renderInvoicePdf({
    title: 'CREDIT NOTE',
    number: input.creditNoteNumber,
    issuedAt: new Date(),
    parentInvoiceNumber: input.parent.invoiceNumber,
    reason: input.reason,
    store: {
      legalName: input.parent.storeLegalNameSnap,
      address: input.parent.storeAddressSnap,
      gstin: input.parent.storeGstinSnap,
      stateCode: input.parent.storeStateCodeSnap,
    },
    consumer: {
      name: input.parent.consumerNameSnap,
      billingAddress: input.parent.consumerBillingAddressSnap,
      gstin: input.parent.consumerGstinSnap,
    },
    lines: [
      {
        description: `Reversal — see invoice ${input.parent.invoiceNumber}`,
        hsn: null,
        qty: 1,
        unitPricePaise: input.subtotalReversedPaise,
        gstRateBp: 0,
        taxableValuePaise: input.subtotalReversedPaise,
        cgstPaise: cgst,
        sgstPaise: sgst,
        igstPaise: igst,
        totalPaise: input.subtotalReversedPaise + input.taxReversedPaise,
      },
    ],
    totals: {
      subtotalPaise: input.subtotalReversedPaise,
      discountPaise: 0,
      taxableValuePaise: input.subtotalReversedPaise,
      cgstPaise: cgst,
      sgstPaise: sgst,
      igstPaise: igst,
      tcsPaise: input.tcsReversedPaise,
      grandTotalPaise: input.grandTotalReversedPaise,
    },
  });
  const up = await uploadObject(buffer, {
    ...documentPdfLocation(input.parent.legalEntityId, input.creditNoteId),
    resourceType: 'raw',
    contentType: 'application/pdf',
    visibility: 'private',
  });
  await db.update(creditNotes).set({ pdfKey: up.publicId }).where(eq(creditNotes.id, input.creditNoteId));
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


