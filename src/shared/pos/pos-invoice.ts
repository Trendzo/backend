/**
 * GST invoice for an offline POS (counter) sale.
 *
 * Distinct series (`POS`) so counter-sale numbers never mix with marketplace tax invoices (`INV`).
 * TCS is 0 (the retailer's own sale, no platform withholding). The invoice carries the sale's rupee round-off, so its
 * total is exactly what the customer paid.
 *
 * Written INSIDE the sale transaction by the shared invoice writer: numbered atomically with the sale,
 * its lines stored, and its PDF queued on the outbox.
 */
import { invoiceParty } from '@/shared/store/seller-identity.js';
import type { retailerStores } from '@/db/schema/index.js';
import type { Tx } from '@/shared/db/executor.js';
import { insertInvoice } from '@/shared/invoicing/insert-invoice.js';
import { DocumentSeries } from '@/shared/invoicing/numbering.js';
import { splitCounterTax } from '@/shared/invoicing/ensure-lines.js';
import type { CustomerSnap } from './customers.js';
import type { PosPricedLine } from './pricing.js';

type Store = typeof retailerStores.$inferSelect;

export type PosInvoiceData = {
  saleId: string;
  store: Store;
  customer: CustomerSnap;
  lines: PosPricedLine[];
  /** The stored sale item behind each line, in the same order: how a return finds the invoice line. */
  saleItemIds: string[];
  taxSplitKind: 'intra_state' | 'inter_state';
  cgstPaise: number;
  /** Signed: what the sale was rounded by to a whole rupee. */
  roundOffPaise: number;
};

/**
 * Allocate the next POS invoice number and insert the invoice (header + lines) within the sale txn.
 * Returns the new invoice id + number; the caller links it onto pos_sales.invoiceId.
 */
export async function insertPosInvoice(
  tx: Tx,
  data: PosInvoiceData,
): Promise<{ invoiceId: string; invoiceNumber: string }> {
  const store = data.store;
  const tax = splitCounterTax(data.taxSplitKind, data.cgstPaise, data.lines.map((l) => l.gstPaise));

  // Composition dealers issue a Bill of Supply (no GST charged); regular dealers a Tax Invoice.
  return insertInvoice(tx, {
    kind: store.gstScheme === 'composition' ? 'bill_of_supply' : 'pos_tax_invoice',
    series: DocumentSeries.posInvoice,
    issuedAt: new Date(),
    legalEntityId: store.legalEntityId,
    storeId: store.id,
    source: { posSaleId: data.saleId },
    seller: invoiceParty(store),
    recipient: {
      name: data.customer.name?.trim() || 'Walk-in customer',
      // A registered buyer's invoice carries their address; a walk-in's carries none, which is allowed.
      address: data.customer.address?.trim() || 'Counter sale',
      gstin: data.customer.gstin,
      // The state a registered buyer is in is the first two digits of their GSTIN.
      ...(data.customer.gstin ? { stateCode: data.customer.gstin.slice(0, 2) } : {}),
    },
    taxSplitKind: data.taxSplitKind,
    roundOffPaise: data.roundOffPaise,
    lines: data.lines.map((l, i) => ({
      posSaleItemId: data.saleItemIds[i]!,
      description: `${l.listingNameSnap} (${l.attributesLabelSnap})`,
      hsn: l.hsnSnap,
      qty: l.qty,
      unitPricePaise: l.unitMrpPaise,
      grossPaise: l.taxableValuePaise,
      discountPaise: 0,
      gstRateBp: l.gstRateBp,
      cgstPaise: tax.cgst[i]!,
      sgstPaise: tax.sgst[i]!,
      igstPaise: tax.igst[i]!,
    })),
  });
}
