/**
 * GST invoice for an offline POS (counter) sale.
 *
 * Distinct series (`POS`) so counter-sale numbers never mix with marketplace tax invoices (`INV`).
 * TCS is 0 (the retailer's own sale, no platform withholding). The sale's rupee round-off lives on the
 * sale, not the invoice, so the invoice total is exactly taxable + tax.
 *
 * Written INSIDE the sale transaction by the shared invoice writer: numbered atomically with the sale,
 * its lines stored, and its PDF queued on the outbox.
 */
import type { retailerStores } from '@/db/schema/index.js';
import type { Tx } from '@/shared/db/executor.js';
import { insertInvoice } from '@/shared/invoicing/insert-invoice.js';
import { DocumentSeries } from '@/shared/invoicing/numbering.js';
import { allocateProportional } from '@/shared/money/allocate.js';
import type { PosPricedLine } from './pricing.js';

type Store = typeof retailerStores.$inferSelect;

export type PosInvoiceData = {
  saleId: string;
  store: Store;
  customerName: string | null;
  customerPhone: string | null;
  customerGstin: string | null;
  lines: PosPricedLine[];
  taxSplitKind: 'intra_state' | 'inter_state';
  taxableValuePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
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
  const inter = data.taxSplitKind === 'inter_state';
  // The sale carries one CGST/SGST figure for the whole bill; share it over the lines by their tax so each
  // line's CGST + SGST equals its GST and the lines add up to the sale's figures exactly.
  const cgstShares = inter
    ? data.lines.map(() => 0)
    : data.lines.some((l) => l.gstPaise > 0)
      ? allocateProportional(data.cgstPaise, data.lines.map((l) => l.gstPaise))
      : data.lines.map(() => 0);

  // Composition dealers issue a Bill of Supply (no GST charged); regular dealers a Tax Invoice.
  return insertInvoice(tx, {
    kind: store.gstScheme === 'composition' ? 'bill_of_supply' : 'pos_tax_invoice',
    series: DocumentSeries.posInvoice,
    issuedAt: new Date(),
    legalEntityId: store.legalEntityId,
    storeId: store.id,
    source: { posSaleId: data.saleId },
    seller: { name: store.legalName, address: store.address, gstin: store.gstin, stateCode: store.stateCode },
    recipient: {
      name: data.customerName?.trim() || 'Walk-in customer',
      address: data.customerPhone?.trim() || 'Counter sale',
      gstin: data.customerGstin ?? null,
    },
    taxSplitKind: data.taxSplitKind,
    lines: data.lines.map((l, i) => ({
      description: `${l.listingNameSnap} (${l.attributesLabelSnap})`,
      hsn: l.hsnSnap,
      qty: l.qty,
      unitPricePaise: l.unitMrpPaise,
      grossPaise: l.taxableValuePaise,
      discountPaise: 0,
      gstRateBp: l.gstRateBp,
      cgstPaise: cgstShares[i]!,
      sgstPaise: inter ? 0 : l.gstPaise - cgstShares[i]!,
      igstPaise: inter ? l.gstPaise : 0,
    })),
  });
}
