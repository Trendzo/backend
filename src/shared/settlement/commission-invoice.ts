/**
 * §18 — commission invoice (ClosetX → retailer; input tax credit for the store).
 *
 * Interim per-order form, replaced by the per-payout invoice (one per store per payout cycle).
 * Numbered in the platform's own series, never under the retailer's entity.
 */
import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { invoices, orders as ordersTable, retailerStores as retailerStoresTable } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { documentPdfUrl } from '@/shared/invoicing/document-url.js';
import { insertInvoice } from '@/shared/invoicing/insert-invoice.js';
import { DocumentSeries } from '@/shared/invoicing/numbering.js';

const COMMISSION_GST_RATE_BP = 1800;

export type IssueCommissionInvoiceResult = {
  invoiceId: string;
  invoiceNumber: string;
  alreadyExisted: boolean;
  pdfUrl: string | null;
};

export async function issueCommissionInvoiceForOrder(input: {
  orderId: string;
}): Promise<IssueCommissionInvoiceResult> {
  return await db.transaction(async (tx) => {
    const existing = await tx.query.invoices.findFirst({
      where: and(eq(invoices.orderId, input.orderId), eq(invoices.kind, 'commission_invoice')),
    });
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

    const commissionPaise = Math.floor((order.itemsSubtotalPaise * order.platformFeeBpSnap) / 10_000);
    if (commissionPaise === 0) throw new AppError(409, ErrorCode.InvalidState, 'Commission is zero — no invoice needed');
    const tax = Math.floor((commissionPaise * COMMISSION_GST_RATE_BP) / 10_000);
    const intra = order.taxSplitKind === 'intra_state';
    const cgst = intra ? Math.floor(tax / 2) : 0;

    const { invoiceId, invoiceNumber } = await insertInvoice(tx, {
      kind: 'commission_invoice',
      series: DocumentSeries.commissionInvoice,
      issuedAt: new Date(),
      legalEntityId: store.legalEntityId,
      storeId: store.id,
      source: { orderId: order.id },
      // Placeholder platform identity: replaced by the configured ClosetX entity in the per-payout invoice.
      seller: { name: 'ClosetX', address: 'ClosetX Platform Services', gstin: 'PLATFORM-GSTIN', stateCode: store.stateCode },
      recipient: { name: store.legalName, address: store.address, gstin: store.gstin },
      taxSplitKind: order.taxSplitKind,
      lines: [
        {
          description: `Platform commission for order ${order.id}`,
          hsn: '9985',
          qty: 1,
          unitPricePaise: commissionPaise,
          grossPaise: commissionPaise,
          discountPaise: 0,
          gstRateBp: COMMISSION_GST_RATE_BP,
          cgstPaise: cgst,
          sgstPaise: intra ? tax - cgst : 0,
          igstPaise: intra ? 0 : tax,
        },
      ],
    });
    return { invoiceId, invoiceNumber, alreadyExisted: false, pdfUrl: null };
  });
}
