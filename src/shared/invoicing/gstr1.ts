/**
 * GSTR-1 for ONE seller and ONE Indian calendar month, built from the documents' own lines.
 *
 * Source of truth: `invoice_lines` and `credit_note_lines`, never the order or sale tables, so a return is a
 * credit note that subtracts, a supplementary invoice never double-counts an item, and every figure equals what
 * the seller's documents say. A document belongs to the month it was ISSUED in (IST); a return accepted after the
 * month was filed lands in the month of its credit note (decision Q13).
 *
 * Online orders are supplies made through ClosetX (an e-commerce operator that collects the tax): they are ONE
 * "via marketplace" line per month under ClosetX's GSTIN (decision Q8), net of returns. Counter sales are the
 * seller's own: B2B by invoice, B2C by place of supply and rate. The exact portal table for the marketplace line is
 * a question for the seller's CA; the figures here are the inputs to it.
 *
 * Fails closed: a document in the period that has no lines (issued before lines existed) stops the report instead
 * of silently under-reporting. The repair job writes those lines.
 */
import { and, eq, gte, inArray, isNotNull, lt, notExists, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { creditNoteLines, creditNotes, invoiceLines, invoices } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { getPlatformEntity, PLATFORM_ENTITY_ID } from '@/shared/platform-entity.js';
import { istDate, istMonthRange } from '@/shared/time/ist.js';

/** Documents that are a seller's own taxable supply. A bill of supply (composition) and ClosetX's commission invoice are not. */
export const SELLER_KINDS = ['tax_invoice', 'supplementary_invoice', 'pos_tax_invoice'] as const;

/**
 * Whose return it is. A seller's return holds their sales to customers. ClosetX's own return holds the commission
 * invoices it issues to sellers, under its own GSTIN.
 */
export type GstScope =
  | { kind: 'seller'; storeId: string }
  | { kind: 'platform' }
  /** Every seller's online supplies: what ClosetX, as the e-commerce operator, collects tax at source on. */
  | { kind: 'operator' };

export type GstFact = {
  doc: 'invoice' | 'credit_note';
  channel: 'online' | 'counter';
  series: string;
  sequenceNo: number;
  documentNumber: string;
  /** The seller the document was issued for. */
  sellerGstin: string;
  /** For a credit note: the invoice it reverses. */
  parentNumber: string | null;
  documentDate: Date;
  buyerGstin: string | null;
  /** State the supply is made in: what the portal checks the tax heads against. */
  placeOfSupply: string;
  taxSplitKind: 'intra_state' | 'inter_state';
  hsn: string;
  rateBp: number;
  /** Signed: a credit note's figures are negative, so every total is simply the sum. */
  qty: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
};

const UNCLASSIFIED_HSN = '(unclassified)';

/** The invoice's place of supply; a return cannot be filed without it. */
function placeOf(inv: { placeOfSupply: string | null; invoiceNumber: string }): string {
  if (!inv.placeOfSupply) {
    throw new AppError(409, ErrorCode.InvalidState, `Invoice ${inv.invoiceNumber} has no place of supply recorded, so it cannot be filed`);
  }
  return inv.placeOfSupply;
}

/** An online order is sold through ClosetX; everything else (counter sale, commission invoice) is the issuer's own supply. */
const channelOf = (inv: { orderId: string | null }): 'online' | 'counter' => (inv.orderId ? 'online' : 'counter');

export async function loadGstFacts(input: { scope: GstScope; start: Date; end: Date }): Promise<GstFact[]> {
  const { scope, start, end } = input;
  const invoiceScope =
    scope.kind === 'seller'
      ? and(eq(invoices.storeId, scope.storeId), eq(invoices.status, 'issued'), inArray(invoices.kind, [...SELLER_KINDS]))
      : scope.kind === 'operator'
        ? and(eq(invoices.status, 'issued'), inArray(invoices.kind, [...SELLER_KINDS]), isNotNull(invoices.orderId))
        : and(eq(invoices.legalEntityId, PLATFORM_ENTITY_ID), eq(invoices.status, 'issued'), eq(invoices.kind, 'commission_invoice'));

  const missingInvoiceLines = await db
    .select({ id: invoices.id })
    .from(invoices)
    .where(
      and(
        invoiceScope,
        gte(invoices.issuedAt, start),
        lt(invoices.issuedAt, end),
        notExists(db.select({ one: sql`1` }).from(invoiceLines).where(eq(invoiceLines.invoiceId, invoices.id))),
      ),
    )
    .limit(1);
  const missingNoteLines = await db
    .select({ id: creditNotes.id })
    .from(creditNotes)
    .innerJoin(invoices, eq(invoices.id, creditNotes.parentInvoiceId))
    .where(
      and(
        invoiceScope,
        gte(creditNotes.issuedAt, start),
        lt(creditNotes.issuedAt, end),
        notExists(db.select({ one: sql`1` }).from(creditNoteLines).where(eq(creditNoteLines.creditNoteId, creditNotes.id))),
      ),
    )
    .limit(1);
  if (missingInvoiceLines.length > 0 || missingNoteLines.length > 0) {
    throw new AppError(
      409,
      ErrorCode.InvalidState,
      'Some documents in this period were issued before line detail was recorded. Run the document repair before filing.',
    );
  }

  const invoiceRows = await db
    .select({ inv: invoices, line: invoiceLines })
    .from(invoiceLines)
    .innerJoin(invoices, eq(invoices.id, invoiceLines.invoiceId))
    .where(and(invoiceScope, gte(invoices.issuedAt, start), lt(invoices.issuedAt, end)));

  const noteRows = await db
    .select({ cn: creditNotes, cnl: creditNoteLines, line: invoiceLines, inv: invoices })
    .from(creditNoteLines)
    .innerJoin(creditNotes, eq(creditNotes.id, creditNoteLines.creditNoteId))
    .innerJoin(invoiceLines, eq(invoiceLines.id, creditNoteLines.invoiceLineId))
    .innerJoin(invoices, eq(invoices.id, creditNotes.parentInvoiceId))
    .where(and(invoiceScope, gte(creditNotes.issuedAt, start), lt(creditNotes.issuedAt, end)));

  const facts: GstFact[] = [];
  for (const { inv, line } of invoiceRows) {
    facts.push({
      doc: 'invoice',
      channel: channelOf(inv),
      series: inv.series,
      sequenceNo: inv.sequenceNo,
      documentNumber: inv.invoiceNumber,
      sellerGstin: inv.storeGstinSnap,
      parentNumber: null,
      documentDate: inv.issuedAt!,
      buyerGstin: inv.consumerGstinSnap,
      placeOfSupply: placeOf(inv),
      taxSplitKind: inv.taxSplitKind,
      hsn: line.hsn ?? UNCLASSIFIED_HSN,
      rateBp: line.gstRateBp,
      qty: line.qty,
      taxablePaise: line.taxableValuePaise,
      cgstPaise: line.cgstPaise,
      sgstPaise: line.sgstPaise,
      igstPaise: line.igstPaise,
    });
  }
  for (const { cn, cnl, line, inv } of noteRows) {
    facts.push({
      doc: 'credit_note',
      channel: channelOf(inv),
      series: cn.series,
      sequenceNo: cn.sequenceNo,
      documentNumber: cn.creditNoteNumber,
      sellerGstin: inv.storeGstinSnap,
      parentNumber: inv.invoiceNumber,
      documentDate: cn.issuedAt,
      buyerGstin: inv.consumerGstinSnap,
      placeOfSupply: placeOf(inv),
      taxSplitKind: inv.taxSplitKind,
      hsn: line.hsn ?? UNCLASSIFIED_HSN,
      rateBp: line.gstRateBp,
      qty: -cnl.qty,
      taxablePaise: -cnl.taxableValuePaise,
      cgstPaise: -cnl.cgstPaise,
      sgstPaise: -cnl.sgstPaise,
      igstPaise: -cnl.igstPaise,
    });
  }
  return facts;
}

// ───────────────────────────────────────── pure builder ─────────────────────────────────────────

type Amounts = { taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number };
const zero = (): Amounts => ({ taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0 });
const add = (a: Amounts, f: Amounts) => {
  a.taxablePaise += f.taxablePaise;
  a.cgstPaise += f.cgstPaise;
  a.sgstPaise += f.sgstPaise;
  a.igstPaise += f.igstPaise;
};

function group<K extends string, T>(facts: GstFact[], keyOf: (f: GstFact) => K, init: (f: GstFact) => T, merge: (row: T, f: GstFact) => void) {
  const rows = new Map<K, T>();
  for (const f of facts) {
    const key = keyOf(f);
    let row = rows.get(key);
    if (!row) {
      row = init(f);
      rows.set(key, row);
    }
    merge(row, f);
  }
  return [...rows.values()];
}

export type Gstr1 = ReturnType<typeof buildGstr1>;

export function buildGstr1(facts: GstFact[], opts: { ecoGstin: string | null }) {
  const counter = facts.filter((f) => f.channel === 'counter');
  const online = facts.filter((f) => f.channel === 'online');

  // Table 4: counter invoices to registered buyers, one row per invoice and rate.
  const b2b = group(
    counter.filter((f) => f.doc === 'invoice' && f.buyerGstin),
    (f) => `${f.documentNumber}|${f.rateBp}`,
    (f) => ({ gstin: f.buyerGstin!, invoiceNumber: f.documentNumber, invoiceDate: istDate(f.documentDate), placeOfSupply: f.placeOfSupply, rateBp: f.rateBp, ...zero() }),
    (row, f) => add(row, f),
  );

  // Table 9B: credit notes to registered buyers (counter), one row per note and rate.
  const cdnr = group(
    counter.filter((f) => f.doc === 'credit_note' && f.buyerGstin),
    (f) => `${f.documentNumber}|${f.rateBp}`,
    (f) => ({ gstin: f.buyerGstin!, noteNumber: f.documentNumber, noteDate: istDate(f.documentDate), invoiceNumber: f.parentNumber!, placeOfSupply: f.placeOfSupply, rateBp: f.rateBp, ...zero() }),
    (row, f) => add(row, f),
  );

  // Table 7: counter sales to unregistered buyers, by place of supply and rate, net of their credit notes.
  const b2cs = group(
    counter.filter((f) => !f.buyerGstin),
    (f) => `${f.placeOfSupply}|${f.rateBp}`,
    (f) => ({ placeOfSupply: f.placeOfSupply, rateBp: f.rateBp, ...zero() }),
    (row, f) => add(row, f),
  );

  // Supplies through the marketplace: one line for the month, net.
  const ecoAmounts = zero();
  for (const f of online) add(ecoAmounts, f);
  const marketplace = online.length > 0 ? { ecoGstin: opts.ecoGstin, ...ecoAmounts } : null;

  // Table 12: HSN summary, every channel, net of returns.
  const hsn = group(
    facts,
    (f) => `${f.hsn}|${f.rateBp}`,
    (f) => ({ hsn: f.hsn, rateBp: f.rateBp, qty: 0, ...zero() }),
    (row, f) => {
      row.qty += f.qty;
      add(row, f);
    },
  ).sort((a, b) => (a.hsn < b.hsn ? -1 : a.hsn > b.hsn ? 1 : a.rateBp - b.rateBp));

  // Table 13: documents issued, by series (first, last, count).
  const docs = group(
    facts,
    (f) => f.series,
    (f) => ({ series: f.series, kind: f.doc, numbers: new Map<string, number>() }),
    (row, f) => row.numbers.set(f.documentNumber, f.sequenceNo),
  ).map((r) => {
    const sorted = [...r.numbers.entries()].sort((a, b) => a[1] - b[1]);
    return { series: r.series, kind: r.kind, from: sorted[0]![0], to: sorted[sorted.length - 1]![0], count: sorted.length };
  });

  const totals = zero();
  for (const f of facts) add(totals, f);

  return { b2b, cdnr, b2cs, marketplace, hsn, docs, totals };
}

// ───────────────────────────────────────── CSV ─────────────────────────────────────────

const rupees = (paise: number) => (paise / 100).toFixed(2);

/**
 * A text cell. Anything that starts with = + - @ (or a tab / CR) is treated as a formula by spreadsheets, so it is
 * prefixed with an apostrophe; numbers never go through here (a negative amount must stay a number).
 */
export function csvText(value: string | null | undefined): string {
  let v = value ?? '';
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return /[",\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
}

const amountCols = (a: Amounts) => [rupees(a.taxablePaise), rupees(a.igstPaise), rupees(a.cgstPaise), rupees(a.sgstPaise)];
const rate = (bp: number) => (bp / 100).toFixed(2);

/** Every table of the return as one CSV, a titled section each. */
export function gstr1ToCsv(period: string, r: Gstr1): string {
  const out: string[] = [];
  const section = (title: string, header: string[], rows: string[][]) => {
    out.push(csvText(title), header.join(','), ...rows.map((row) => row.join(',')), '');
  };
  out.push(`GSTR-1,${period}`, '');
  section('4 B2B invoices', ['GSTIN', 'Invoice no', 'Date', 'Place of supply', 'Rate %', 'Taxable', 'IGST', 'CGST', 'SGST'],
    r.b2b.map((x) => [csvText(x.gstin), csvText(x.invoiceNumber), x.invoiceDate, x.placeOfSupply, rate(x.rateBp), ...amountCols(x)]));
  section('7 B2C small (net of credit notes)', ['Type', 'Place of supply', 'Rate %', 'Taxable', 'IGST', 'CGST', 'SGST'],
    r.b2cs.map((x) => ['OE', x.placeOfSupply, rate(x.rateBp), ...amountCols(x)]));
  section('9B Credit notes to registered buyers', ['GSTIN', 'Note no', 'Date', 'Invoice no', 'Place of supply', 'Rate %', 'Taxable', 'IGST', 'CGST', 'SGST'],
    r.cdnr.map((x) => [csvText(x.gstin), csvText(x.noteNumber), x.noteDate, csvText(x.invoiceNumber), x.placeOfSupply, rate(x.rateBp), ...amountCols(x)]));
  section('Supplies through an e-commerce operator (net of returns)', ['Operator GSTIN', 'Taxable', 'IGST', 'CGST', 'SGST'],
    r.marketplace ? [[csvText(r.marketplace.ecoGstin ?? ''), ...amountCols(r.marketplace)]] : []);
  section('12 HSN summary (net of returns)', ['HSN', 'Rate %', 'Quantity', 'Taxable', 'IGST', 'CGST', 'SGST'],
    r.hsn.map((x) => [csvText(x.hsn), rate(x.rateBp), String(x.qty), ...amountCols(x)]));
  section('13 Documents issued', ['Series', 'Kind', 'From', 'To', 'Count'],
    r.docs.map((x) => [csvText(x.series), x.kind, csvText(x.from), csvText(x.to), String(x.count)]));
  return out.join('\r\n') + '\r\n';
}

/** The whole return for one seller and one IST month. */
export async function buildGstr1ForPeriod(input: { scope: GstScope; period: string }) {
  const { start, end } = istMonthRange(input.period);
  const facts = await loadGstFacts({ scope: input.scope, start, end });
  return buildGstr1(facts, { ecoGstin: getPlatformEntity().gstin });
}
