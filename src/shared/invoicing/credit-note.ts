/**
 * The ONE writer of a credit note (online refunds, counter returns, voids and exchanges all use it).
 *
 * A credit note reverses specific lines of ONE invoice. Its taxable value and tax come from those
 * invoice lines, pro rata for a part quantity: never recomputed from a refund amount. Its date is the date
 * the return was accepted (decision Q13), so a note raised long after the month was filed still lands in the
 * month of the event. The database refuses to credit a line more than once over.
 */
import { eq, inArray, sql } from 'drizzle-orm';
import { creditNoteLines, creditNotes, invoices } from '@/db/schema/index.js';
import type { Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { newId } from '@/shared/ids.js';
import { proRataShare } from '@/shared/money/allocate.js';
import { computeTcs } from '@/shared/money/tcs.js';
import { MoneyJobKind } from '@/shared/jobs/kinds.js';
import { enqueueJob } from '@/shared/jobs/outbox.js';
import { ensureInvoiceLines } from './ensure-lines.js';
import { DocumentSeries, nextDocumentNumber } from './numbering.js';

/**
 * What to reverse on one invoice line: some of its quantity (goods; the figures follow pro rata), or an
 * explicit amount (a service line such as a commission, where there is no quantity to hand back).
 */
export type CreditPick =
  | { invoiceLineId: string; qty: number }
  | { invoiceLineId: string; amounts: { taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number } };

const COUNTER_KINDS = new Set(['pos_tax_invoice', 'bill_of_supply']);

export async function insertCreditNote(
  tx: Tx,
  input: {
    parentInvoiceId: string;
    refundId?: string | null;
    reason: string;
    issuedAt: Date;
    picks: CreditPick[];
    /**
     * What the buyer is given back, when that is more or less than taxable value plus tax: a counter sale was rounded
     * to the rupee when it was paid, and is refunded to the same figure. The difference is the note's round-off.
     */
    settledTotalPaise?: number;
  },
): Promise<{
  creditNoteId: string;
  creditNoteNumber: string;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  roundOffPaise: number;
}> {
  if (input.picks.length === 0) throw new AppError(409, ErrorCode.InvalidState, 'A credit note needs at least one line');
  const parent = await tx.query.invoices.findFirst({ where: eq(invoices.id, input.parentInvoiceId) });
  if (!parent) throw new AppError(404, ErrorCode.NotFound, 'Parent invoice not found');
  const lines = await ensureInvoiceLines(tx, parent);
  const lineById = new Map(lines.map((l) => [l.id, l]));

  const credited = await tx
    .select({
      invoiceLineId: creditNoteLines.invoiceLineId,
      qty: sql<number>`coalesce(sum(${creditNoteLines.qty}), 0)::int`,
      taxable: sql<number>`coalesce(sum(${creditNoteLines.taxableValuePaise}), 0)::int`,
      cgst: sql<number>`coalesce(sum(${creditNoteLines.cgstPaise}), 0)::int`,
      sgst: sql<number>`coalesce(sum(${creditNoteLines.sgstPaise}), 0)::int`,
      igst: sql<number>`coalesce(sum(${creditNoteLines.igstPaise}), 0)::int`,
    })
    .from(creditNoteLines)
    .where(inArray(creditNoteLines.invoiceLineId, input.picks.map((p) => p.invoiceLineId)))
    .groupBy(creditNoteLines.invoiceLineId);
  const creditedBy = new Map(credited.map((c) => [c.invoiceLineId, c]));

  const drafts = input.picks.map((pick) => {
    const l = lineById.get(pick.invoiceLineId);
    if (!l) throw new AppError(409, ErrorCode.InvalidState, 'Credit line does not belong to the parent invoice');
    const c = creditedBy.get(l.id) ?? { qty: 0, taxable: 0, cgst: 0, sgst: 0, igst: 0 };
    if ('amounts' in pick) {
      const a = pick.amounts;
      if (
        Math.min(a.taxablePaise, a.cgstPaise, a.sgstPaise, a.igstPaise) < 0 ||
        c.taxable + a.taxablePaise > l.taxableValuePaise ||
        c.cgst + a.cgstPaise > l.cgstPaise ||
        c.sgst + a.sgstPaise > l.sgstPaise ||
        c.igst + a.igstPaise > l.igstPaise
      ) {
        throw new AppError(409, ErrorCode.InvalidState, 'That line is already credited');
      }
      return { invoiceLineId: l.id, qty: 0, taxable: a.taxablePaise, cgst: a.cgstPaise, sgst: a.sgstPaise, igst: a.igstPaise };
    }
    if (pick.qty < 1 || c.qty + pick.qty > l.qty) {
      throw new AppError(409, ErrorCode.InvalidState, 'That line is already credited');
    }
    const taxable = proRataShare(l.taxableValuePaise, l.qty, pick.qty, c.qty, c.taxable);
    const cgst = proRataShare(l.cgstPaise, l.qty, pick.qty, c.qty, c.cgst);
    const sgst = proRataShare(l.sgstPaise, l.qty, pick.qty, c.qty, c.sgst);
    const igst = proRataShare(l.igstPaise, l.qty, pick.qty, c.qty, c.igst);
    return { invoiceLineId: l.id, qty: pick.qty, taxable, cgst, sgst, igst };
  });

  const sum = (pick: (d: (typeof drafts)[number]) => number) => drafts.reduce((s, d) => s + pick(d), 0);
  const taxable = sum((d) => d.taxable);
  const cgst = sum((d) => d.cgst);
  const sgst = sum((d) => d.sgst);
  const igst = sum((d) => d.igst);
  const roundOff = (input.settledTotalPaise ?? taxable + cgst + sgst + igst) - (taxable + cgst + sgst + igst);

  const series = COUNTER_KINDS.has(parent.kind) ? DocumentSeries.posCreditNote : DocumentSeries.creditNote;
  const { fiscalYear, sequenceNo, number } = await nextDocumentNumber(tx, {
    legalEntityId: parent.legalEntityId,
    series,
    issuedAt: input.issuedAt,
  });
  const creditNoteId = newId('cn');
  await tx.insert(creditNotes).values({
    id: creditNoteId,
    parentInvoiceId: parent.id,
    refundId: input.refundId ?? null,
    legalEntityId: parent.legalEntityId,
    fiscalYear,
    series,
    sequenceNo,
    creditNoteNumber: number,
    calcVersion: 2,
    consumerNameSnap: parent.consumerNameSnap,
    consumerBillingAddressSnap: parent.consumerBillingAddressSnap,
    consumerGstinSnap: parent.consumerGstinSnap,
    reason: input.reason,
    subtotalReversedPaise: taxable,
    taxReversedPaise: cgst + sgst + igst,
    cgstReversedPaise: cgst,
    sgstReversedPaise: sgst,
    igstReversedPaise: igst,
    tcsReversedPaise: computeTcs(taxable, parent.tcsRateBpSnap),
    roundOffReversedPaise: roundOff,
    grandTotalReversedPaise: taxable + cgst + sgst + igst + roundOff,
    pdfUrl: null,
    issuedAt: input.issuedAt,
  });
  await tx.insert(creditNoteLines).values(
    drafts.map((d) => ({
      id: newId('cnl'),
      creditNoteId,
      invoiceLineId: d.invoiceLineId,
      qty: d.qty,
      taxableValuePaise: d.taxable,
      cgstPaise: d.cgst,
      sgstPaise: d.sgst,
      igstPaise: d.igst,
      lineTotalPaise: d.taxable + d.cgst + d.sgst + d.igst,
    })),
  );
  await enqueueJob(tx, { kind: MoneyJobKind.DocumentRender, subjectId: creditNoteId });
  return { creditNoteId, creditNoteNumber: number, taxablePaise: taxable, cgstPaise: cgst, sgstPaise: sgst, igstPaise: igst, roundOffPaise: roundOff };
}

/** The invoice lines of an invoice that cover these counter-sale items (for returns and exchanges). */
export async function counterCreditPicks(
  tx: Tx,
  invoiceId: string,
  items: { saleItemId: string; qty: number }[],
): Promise<CreditPick[]> {
  const parent = await tx.query.invoices.findFirst({ where: eq(invoices.id, invoiceId) });
  if (!parent) throw new AppError(404, ErrorCode.NotFound, 'Parent invoice not found');
  const lines = await ensureInvoiceLines(tx, parent);
  const bySaleItem = new Map(lines.filter((l) => l.posSaleItemId).map((l) => [l.posSaleItemId!, l.id]));
  return items.map((it) => {
    const invoiceLineId = bySaleItem.get(it.saleItemId);
    if (!invoiceLineId) throw new AppError(409, ErrorCode.InvalidState, 'Sale item is not on the invoice');
    return { invoiceLineId, qty: it.qty };
  });
}

/** Every line of an invoice, in full: a void or a full reversal. */
export async function fullCreditPicks(tx: Tx, invoiceId: string): Promise<CreditPick[]> {
  const parent = await tx.query.invoices.findFirst({ where: eq(invoices.id, invoiceId) });
  if (!parent) throw new AppError(404, ErrorCode.NotFound, 'Parent invoice not found');
  const lines = await ensureInvoiceLines(tx, parent);
  const used = await tx
    .select({ id: creditNoteLines.invoiceLineId, qty: sql<number>`coalesce(sum(${creditNoteLines.qty}),0)::int` })
    .from(creditNoteLines)
    .where(inArray(creditNoteLines.invoiceLineId, lines.map((l) => l.id)))
    .groupBy(creditNoteLines.invoiceLineId);
  const usedBy = new Map(used.map((u) => [u.id, u.qty]));
  return lines
    .map((l) => ({ invoiceLineId: l.id, qty: l.qty - (usedBy.get(l.id) ?? 0) }))
    .filter((p) => p.qty > 0);
}
