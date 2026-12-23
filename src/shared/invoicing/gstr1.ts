/**
 * GSTR-1 for ONE seller and ONE return period (an IST month or quarter), built from the documents' own lines.
 *
 * Source of truth: `invoice_lines` and `credit_note_lines`, never the order or sale tables, so a return is a
 * credit note that subtracts, a supplementary invoice never double-counts an item, and every figure equals what
 * the seller's documents say. A document belongs to the month it was ISSUED in (IST); a return accepted after the
 * month was filed lands in the month of its credit note (decision Q13).
 *
 * ClosetX is a marketplace (CGST s.52): the retailer is the supplier of every online order too, so online sales
 * sit in the same outward tables as counter sales (B2B / B2CL / B2CS), carrying ClosetX's GSTIN as the
 * e-commerce operator, and are ALSO summarised in Table 14 (supplies through an operator that collects TCS).
 * Table 14 is the operator detail of supplies already in the outward tables, not extra liability. Provisional
 * until a CA confirms (decision Q8 as refined on 2026-12-23).
 *
 * Fails closed: a document in the period that has no lines (issued before lines existed) stops the report instead
 * of silently under-reporting. The repair job writes those lines.
 */
import { and, asc, eq, gte, inArray, isNotNull, lt, notExists, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { creditNoteLines, creditNotes, invoiceLines, invoices } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { getPlatformEntity, PLATFORM_ENTITY_ID } from '@/shared/platform-entity.js';
import { listingTaxByItem } from './listing-tax.js';
import { defaultUqc } from '@/shared/gst-portal/uqc.js';
import { istDate, parseReturnPeriod } from '@/shared/time/ist.js';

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
  uqc: string;
  rateBp: number;
  /** The whole document's value, and the invoice's (for a note: the invoice it reverses). Decides B2C large. */
  documentValuePaise: number;
  invoiceValuePaise: number;
  invoiceDate: Date;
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

/**
 * Every document line a period's books are made of: invoice lines issued in it, and credit-note lines raised in
 * it with the invoice line each reverses. One definition for the returns and the profit report.
 */
export async function loadDocumentLines(input: { scope: GstScope; start: Date; end: Date }) {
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
  return { invoiceRows, noteRows };
}

export async function loadGstFacts(input: { scope: GstScope; start: Date; end: Date }): Promise<GstFact[]> {
  const { invoiceRows, noteRows } = await loadDocumentLines(input);

  // A document cannot be edited, so a line issued without an HSN takes the product's current one: adding the code
  // to the product is how the seller completes an earlier period.
  const listingTax = await listingTaxByItem(db, [...invoiceRows, ...noteRows].map((r) => r.line).filter((l) => !l.hsn));
  const hsnOf = (line: (typeof invoiceRows)[number]['line']) => line.hsn ?? (listingTax(line)?.hsn || UNCLASSIFIED_HSN);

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
      hsn: hsnOf(line),
      uqc: line.uqc ?? defaultUqc(hsnOf(line)),
      rateBp: line.gstRateBp,
      documentValuePaise: inv.grandTotalPaise,
      invoiceValuePaise: inv.grandTotalPaise,
      invoiceDate: inv.issuedAt!,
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
      hsn: hsnOf(line),
      uqc: line.uqc ?? defaultUqc(hsnOf(line)),
      rateBp: line.gstRateBp,
      documentValuePaise: cn.grandTotalReversedPaise,
      invoiceValuePaise: inv.grandTotalPaise,
      invoiceDate: inv.issuedAt!,
      qty: -cnl.qty,
      taxablePaise: -cnl.taxableValuePaise,
      cgstPaise: -cnl.cgstPaise,
      sgstPaise: -cnl.sgstPaise,
      igstPaise: -cnl.igstPaise,
    });
  }
  return facts;
}

/** A document that was issued and then voided: it leaves the tables but stays in the Table 13 count. */
export type CancelledDoc = { doc: 'invoice' | 'credit_note'; series: string; sequenceNo: number; documentNumber: string };

/** Voided counter bills of the period and the credit notes that voided them. */
export async function loadCancelledDocs(input: { scope: GstScope; start: Date; end: Date }): Promise<CancelledDoc[]> {
  if (input.scope.kind !== 'seller') return [];
  const voided = and(
    eq(invoices.storeId, input.scope.storeId),
    eq(invoices.status, 'credited'),
    inArray(invoices.kind, [...SELLER_KINDS]),
    gte(invoices.issuedAt, input.start),
    lt(invoices.issuedAt, input.end),
  );
  const inv = await db
    .select({ series: invoices.series, sequenceNo: invoices.sequenceNo, documentNumber: invoices.invoiceNumber })
    .from(invoices)
    .where(voided)
    .orderBy(asc(invoices.sequenceNo));
  const notes = await db
    .select({ series: creditNotes.series, sequenceNo: creditNotes.sequenceNo, documentNumber: creditNotes.creditNoteNumber })
    .from(creditNotes)
    .innerJoin(invoices, eq(invoices.id, creditNotes.parentInvoiceId))
    .where(voided)
    .orderBy(asc(creditNotes.sequenceNo));
  return [
    ...inv.map((r) => ({ doc: 'invoice' as const, ...r })),
    ...notes.map((r) => ({ doc: 'credit_note' as const, ...r })),
  ];
}

// ───────────────────────────────────────── pure builder ─────────────────────────────────────────

/**
 * Inter-state sales to unregistered buyers above this invoice value are listed one by one (Table 5, B2C large);
 * the rest are summed (Table 7). Notification 12/2024-CT lowered it from ₹2.5 lakh to ₹1 lakh.
 */
const B2CL_CHANGE = new Date('2024-07-31T18:30:00.000Z'); // 1 August 2024, IST
export const b2clThresholdPaise = (invoiceDate: Date) => (invoiceDate >= B2CL_CHANGE ? 10_000_000 : 25_000_000);

const isB2cl = (f: GstFact) =>
  !f.buyerGstin && f.taxSplitKind === 'inter_state' && f.invoiceValuePaise > b2clThresholdPaise(f.invoiceDate);

type Amounts = { taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number };
const zero = (): Amounts => ({ taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0 });
const add = (a: Amounts, f: Amounts) => {
  a.taxablePaise += f.taxablePaise;
  a.cgstPaise += f.cgstPaise;
  a.sgstPaise += f.sgstPaise;
  a.igstPaise += f.igstPaise;
};
/** A credit note is stated on the portal as positive figures: the table itself says it reduces. */
const subtract = (a: Amounts, f: Amounts) => {
  a.taxablePaise -= f.taxablePaise;
  a.cgstPaise -= f.cgstPaise;
  a.sgstPaise -= f.sgstPaise;
  a.igstPaise -= f.igstPaise;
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

export function buildGstr1(facts: GstFact[], opts: { ecoGstin: string | null; cancelled?: CancelledDoc[] }) {
  const invoiceFacts = facts.filter((f) => f.doc === 'invoice');
  const noteFacts = facts.filter((f) => f.doc === 'credit_note');
  /** The operator an online supply was made through; null for the seller's own counter sale. */
  const etin = (f: GstFact) => (f.channel === 'online' ? opts.ecoGstin : null);

  // Table 4: invoices to registered buyers, one row per invoice and rate.
  const b2b = group(
    invoiceFacts.filter((f) => f.buyerGstin),
    (f) => `${f.documentNumber}|${f.rateBp}`,
    (f) => ({ gstin: f.buyerGstin!, etin: etin(f), invoiceNumber: f.documentNumber, invoiceDate: istDate(f.documentDate), invoiceValuePaise: f.invoiceValuePaise, placeOfSupply: f.placeOfSupply, rateBp: f.rateBp, ...zero() }),
    (row, f) => add(row, f),
  );

  // Table 5: large inter-state invoices to unregistered buyers, one row per invoice and rate.
  const b2cl = group(
    invoiceFacts.filter(isB2cl),
    (f) => `${f.documentNumber}|${f.rateBp}`,
    (f) => ({ etin: etin(f), invoiceNumber: f.documentNumber, invoiceDate: istDate(f.documentDate), invoiceValuePaise: f.invoiceValuePaise, placeOfSupply: f.placeOfSupply, rateBp: f.rateBp, ...zero() }),
    (row, f) => add(row, f),
  );

  // Table 9B: credit notes, against registered buyers (CDNR) and against B2C large invoices (CDNUR).
  const cdnr = group(
    noteFacts.filter((f) => f.buyerGstin),
    (f) => `${f.documentNumber}|${f.rateBp}`,
    (f) => ({ gstin: f.buyerGstin!, noteNumber: f.documentNumber, noteDate: istDate(f.documentDate), noteValuePaise: f.documentValuePaise, invoiceNumber: f.parentNumber!, placeOfSupply: f.placeOfSupply, rateBp: f.rateBp, ...zero() }),
    (row, f) => subtract(row, f),
  );
  const cdnur = group(
    noteFacts.filter(isB2cl),
    (f) => `${f.documentNumber}|${f.rateBp}`,
    (f) => ({ noteNumber: f.documentNumber, noteDate: istDate(f.documentDate), noteValuePaise: f.documentValuePaise, invoiceNumber: f.parentNumber!, placeOfSupply: f.placeOfSupply, rateBp: f.rateBp, ...zero() }),
    (row, f) => subtract(row, f),
  );

  // Table 7: every other sale to unregistered buyers, net of its credit notes.
  const b2cs = group(
    facts.filter((f) => !f.buyerGstin && !isB2cl(f)),
    (f) => `${f.placeOfSupply}|${f.rateBp}|${f.taxSplitKind}|${etin(f) ?? ''}|${f.channel}`,
    (f) => ({ placeOfSupply: f.placeOfSupply, rateBp: f.rateBp, supply: f.taxSplitKind, etin: etin(f), ...zero() }),
    (row, f) => add(row, f),
  );

  // Table 14: what of the above was supplied through the marketplace, net.
  const online = facts.filter((f) => f.channel === 'online');
  const ecoAmounts = zero();
  for (const f of online) add(ecoAmounts, f);
  const marketplace = online.length > 0 ? { ecoGstin: opts.ecoGstin, ...ecoAmounts } : null;

  // Table 12: HSN summary, net of returns, split by whether the buyer is registered.
  const hsnOf = (rows: GstFact[]) =>
    group(
      rows,
      (f) => `${f.hsn}|${f.uqc}|${f.rateBp}`,
      (f) => ({ hsn: f.hsn, uqc: f.uqc, rateBp: f.rateBp, qty: 0, ...zero() }),
      (row, f) => {
        row.qty += f.qty;
        add(row, f);
      },
    ).sort((a, b) => (a.hsn < b.hsn ? -1 : a.hsn > b.hsn ? 1 : a.rateBp - b.rateBp));
  const hsnB2b = hsnOf(facts.filter((f) => f.buyerGstin));
  const hsnB2c = hsnOf(facts.filter((f) => !f.buyerGstin));

  // Table 13: documents issued, by series (first, last, count, cancelled).
  const issued = new Map<string, { series: string; kind: GstFact['doc']; numbers: Map<string, number>; cancelled: Set<string> }>();
  const entry = (d: { doc: GstFact['doc']; series: string; sequenceNo: number; documentNumber: string }) => {
    let row = issued.get(d.series);
    if (!row) issued.set(d.series, (row = { series: d.series, kind: d.doc, numbers: new Map(), cancelled: new Set() }));
    row.numbers.set(d.documentNumber, d.sequenceNo);
    return row;
  };
  for (const f of facts) entry(f);
  for (const d of opts.cancelled ?? []) entry(d).cancelled.add(d.documentNumber);
  const docs = [...issued.values()].map((r) => {
    const sorted = [...r.numbers.entries()].sort((a, b) => a[1] - b[1]);
    return { series: r.series, kind: r.kind, from: sorted[0]![0], to: sorted[sorted.length - 1]![0], count: sorted.length, cancelled: r.cancelled.size };
  });

  const totals = zero();
  for (const f of facts) add(totals, f);

  return { b2b, b2cl, cdnr, cdnur, b2cs, marketplace, hsnB2b, hsnB2c, docs, totals };
}

// ───────────────────────────────────────── CSV ─────────────────────────────────────────

/**
 * A text cell. Anything that starts with = + - @ (or a tab / CR) is treated as a formula by spreadsheets, so it is
 * prefixed with an apostrophe; numbers never go through here (a negative amount must stay a number).
 */
export function csvText(value: string | null | undefined): string {
  let v = value ?? '';
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return /[",\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
}

/** One table of the return, as the CSV and the spreadsheet pack both lay it out. Money cells are rupees. */
export type GstTable = { title: string; sheet: string; header: string[]; rows: (string | number)[][] };

const amountHeader = ['Taxable', 'IGST', 'CGST', 'SGST'];
const amountCols = (a: Amounts) => [a.taxablePaise, a.igstPaise, a.cgstPaise, a.sgstPaise].map((p) => p / 100);
const pct = (bp: number) => bp / 100;

export function gstr1Tables(r: Gstr1): GstTable[] {
  const hsnTable = (title: string, sheet: string, rows: Gstr1['hsnB2b']): GstTable => ({
    title,
    sheet,
    header: ['HSN', 'UQC', 'Rate %', 'Quantity', ...amountHeader],
    rows: rows.map((x) => [x.hsn, x.uqc, pct(x.rateBp), x.qty, ...amountCols(x)]),
  });
  return [
    { title: '4 B2B invoices', sheet: 'B2B', header: ['GSTIN', 'Invoice no', 'Date', 'Invoice value', 'Place of supply', 'E-commerce GSTIN', 'Rate %', ...amountHeader],
      rows: r.b2b.map((x) => [x.gstin, x.invoiceNumber, x.invoiceDate, x.invoiceValuePaise / 100, x.placeOfSupply, x.etin ?? '', pct(x.rateBp), ...amountCols(x)]) },
    { title: '5 B2C large invoices', sheet: 'B2CL', header: ['Invoice no', 'Date', 'Invoice value', 'Place of supply', 'E-commerce GSTIN', 'Rate %', ...amountHeader],
      rows: r.b2cl.map((x) => [x.invoiceNumber, x.invoiceDate, x.invoiceValuePaise / 100, x.placeOfSupply, x.etin ?? '', pct(x.rateBp), ...amountCols(x)]) },
    { title: '7 B2C small (net of credit notes)', sheet: 'B2CS', header: ['Type', 'Place of supply', 'E-commerce GSTIN', 'Rate %', ...amountHeader],
      rows: r.b2cs.map((x) => [x.etin ? 'E' : 'OE', x.placeOfSupply, x.etin ?? '', pct(x.rateBp), ...amountCols(x)]) },
    { title: '9B Credit notes to registered buyers', sheet: 'CDNR', header: ['GSTIN', 'Note no', 'Date', 'Invoice no', 'Note value', 'Place of supply', 'Rate %', ...amountHeader],
      rows: r.cdnr.map((x) => [x.gstin, x.noteNumber, x.noteDate, x.invoiceNumber, x.noteValuePaise / 100, x.placeOfSupply, pct(x.rateBp), ...amountCols(x)]) },
    { title: '9B Credit notes against B2C large invoices', sheet: 'CDNUR', header: ['Note no', 'Date', 'Invoice no', 'Note value', 'Place of supply', 'Rate %', ...amountHeader],
      rows: r.cdnur.map((x) => [x.noteNumber, x.noteDate, x.invoiceNumber, x.noteValuePaise / 100, x.placeOfSupply, pct(x.rateBp), ...amountCols(x)]) },
    hsnTable('12 HSN summary, registered buyers (net of returns)', 'HSN B2B', r.hsnB2b),
    hsnTable('12 HSN summary, unregistered buyers (net of returns)', 'HSN B2C', r.hsnB2c),
    { title: '13 Documents issued', sheet: 'Documents', header: ['Series', 'Kind', 'From', 'To', 'Count', 'Cancelled'],
      rows: r.docs.map((x) => [x.series, x.kind, x.from, x.to, x.count, x.cancelled]) },
    { title: '14 Supplies through an e-commerce operator collecting TCS (already in the tables above)', sheet: 'Marketplace', header: ['Operator GSTIN', ...amountHeader],
      rows: r.marketplace ? [[r.marketplace.ecoGstin ?? '', ...amountCols(r.marketplace)]] : [] },
  ];
}

/** Columns that hold money, by header name: printed with two decimals. */
const MONEY_HEADERS = new Set(['Invoice value', 'Note value', 'Rate %', ...amountHeader]);

/** Every table of the return as one CSV, a titled section each. */
export function gstr1ToCsv(period: string, r: Gstr1): string {
  const out: string[] = [`GSTR-1,${period}`, 'Prepared for review, not filed', ''];
  for (const t of gstr1Tables(r)) {
    const cell = (v: string | number, i: number) =>
      typeof v === 'string' ? csvText(v) : MONEY_HEADERS.has(t.header[i]!) ? v.toFixed(2) : String(v);
    out.push(csvText(t.title), t.header.join(','), ...t.rows.map((row) => row.map(cell).join(',')), '');
  }
  return out.join('\r\n') + '\r\n';
}

/** Facts, voided documents and the built return for one period, in one call. */
export async function loadGstr1(input: { scope: GstScope; period: string }) {
  const { start, end } = parseReturnPeriod(input.period);
  const [facts, cancelled] = await Promise.all([
    loadGstFacts({ scope: input.scope, start, end }),
    loadCancelledDocs({ scope: input.scope, start, end }),
  ]);
  const gstr1 = buildGstr1(facts, { ecoGstin: getPlatformEntity().gstin, cancelled });
  return { facts, gstr1 };
}

export async function buildGstr1ForPeriod(input: { scope: GstScope; period: string }) {
  return (await loadGstr1(input)).gstr1;
}
