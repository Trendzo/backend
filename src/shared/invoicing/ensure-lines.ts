/**
 * Documents issued before invoice lines existed have a header and no lines. Anything that works line by
 * line (a credit note, the GST reports) first calls this: it writes the lines the header already implies,
 * once, from the order items / counter-sale items the invoice covered. Idempotent and race-safe
 * (UNIQUE(invoice_id, line_no) + the invoice row lock).
 */
import { eq } from 'drizzle-orm';
import { invoiceLines, invoices, orderItems, orders, posSaleItems } from '@/db/schema/index.js';
import type { Tx } from '@/shared/db/executor.js';
import { newId } from '@/shared/ids.js';
import { allocateProportional } from '@/shared/money/allocate.js';
import type { InvoiceLineDraft } from './insert-invoice.js';
import { orderItemInvoiceLine } from './order-lines.js';

type InvoiceRow = typeof invoices.$inferSelect;

/**
 * A counter bill carries ONE CGST figure for the whole bill; share it over the lines by their tax so each
 * line's CGST + SGST equals its tax and the lines add up to the bill exactly.
 */
export function splitCounterTax(
  split: 'intra_state' | 'inter_state',
  billCgstPaise: number,
  lineGst: number[],
): { cgst: number[]; sgst: number[]; igst: number[] } {
  if (split === 'inter_state') return { cgst: lineGst.map(() => 0), sgst: lineGst.map(() => 0), igst: lineGst };
  const cgst = lineGst.some((g) => g > 0) ? allocateProportional(billCgstPaise, lineGst) : lineGst.map(() => 0);
  return { cgst, sgst: lineGst.map((g, i) => g - cgst[i]!), igst: lineGst.map(() => 0) };
}

async function legacyDrafts(tx: Tx, inv: InvoiceRow): Promise<InvoiceLineDraft[]> {
  if (inv.orderId && (inv.kind === 'tax_invoice' || inv.kind === 'supplementary_invoice')) {
    const order = await tx.query.orders.findFirst({ where: eq(orders.id, inv.orderId) });
    if (!order) return [];
    const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, inv.orderId)).orderBy(orderItems.id);
    return items.map((li) => orderItemInvoiceLine(order, li));
  }
  if (inv.posSaleId) {
    const items = await tx.select().from(posSaleItems).where(eq(posSaleItems.saleId, inv.posSaleId)).orderBy(posSaleItems.id);
    const t = splitCounterTax(inv.taxSplitKind, inv.cgstPaise, items.map((i) => i.gstPaise));
    return items.map((l, i) => ({
      posSaleItemId: l.id,
      description: `${l.listingNameSnap} (${l.attributesLabelSnap})`,
      hsn: l.hsnSnap,
      qty: l.qty,
      unitPricePaise: l.unitMrpPaise,
      grossPaise: l.taxableValuePaise,
      discountPaise: 0,
      gstRateBp: l.gstRateBp,
      cgstPaise: t.cgst[i]!,
      sgstPaise: t.sgst[i]!,
      igstPaise: t.igst[i]!,
    }));
  }
  return [];
}

/** Returns the invoice's lines, writing them first if the invoice predates them. */
export async function ensureInvoiceLines(tx: Tx, inv: InvoiceRow) {
  const existing = await tx.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, inv.id)).orderBy(invoiceLines.lineNo);
  if (existing.length > 0) return existing;
  // Serialise concurrent backfills of one invoice.
  await tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.id, inv.id)).for('update');
  const again = await tx.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, inv.id)).orderBy(invoiceLines.lineNo);
  if (again.length > 0) return again;
  const drafts = await legacyDrafts(tx, inv);
  if (drafts.length === 0) return [];
  await tx.insert(invoiceLines).values(
    drafts.map((l, i) => ({
      id: newId('invl'),
      invoiceId: inv.id,
      lineNo: i + 1,
      orderItemId: l.orderItemId ?? null,
      posSaleItemId: l.posSaleItemId ?? null,
      description: l.description,
      hsn: l.hsn,
      qty: l.qty,
      unitPricePaise: l.unitPricePaise,
      grossPaise: l.grossPaise,
      discountPaise: l.discountPaise,
      taxableValuePaise: l.grossPaise - l.discountPaise,
      gstRateBp: l.gstRateBp,
      cgstPaise: l.cgstPaise,
      sgstPaise: l.sgstPaise,
      igstPaise: l.igstPaise,
      lineTotalPaise: l.grossPaise - l.discountPaise + l.cgstPaise + l.sgstPaise + l.igstPaise,
    })),
  );
  return tx.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, inv.id)).orderBy(invoiceLines.lineNo);
}
