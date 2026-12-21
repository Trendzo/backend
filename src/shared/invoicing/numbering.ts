/**
 * Document numbering: the ONE way a GST document gets its number.
 *
 *   {SERIES}/{FY4}/{SEQ6}     e.g.  INV/2627/000123      (15 characters; the GST limit is 16)
 *
 * One series per document kind, per legal entity (GSTIN), per financial year. The financial year
 * runs 1 April to 31 March on the INDIAN calendar, so a document dated 00:30 IST on 1 April belongs
 * to the new year even though that instant is still 31 March in UTC. The sequence is gap-free: the
 * counter row is bumped inside the issuing transaction, so a rollback gives the number back.
 *
 * Nothing about the format is configurable. It used to be an editable pattern, prefix and reset
 * cycle per seller; every one of those knobs could produce a number the GST rules reject.
 */
import { and, eq, sql } from 'drizzle-orm';
import { invoiceSequenceCounters } from '@/db/schema/index.js';
import type { Executor } from '@/shared/db/executor.js';

/** Every series that exists. A series is a document kind, never a seller or a year. */
export const DocumentSeries = {
  taxInvoice: 'INV',
  supplementaryInvoice: 'SUP',
  posInvoice: 'POS',
  creditNote: 'CRN',
  posCreditNote: 'PCN',
  commissionInvoice: 'CMS',
} as const;
export type DocumentSeries = (typeof DocumentSeries)[keyof typeof DocumentSeries];

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** The calendar date in India for an instant: `{ year, month (1-12) }`. */
export function istYearMonth(at: Date): { year: number; month: number } {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  return { year: ist.getUTCFullYear(), month: ist.getUTCMonth() + 1 };
}

/** The Indian financial year an instant falls in, as "2026-27". */
export function istFiscalYear(at: Date): string {
  const { year, month } = istYearMonth(at);
  const startYear = month >= 4 ? year : year - 1;
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
}

/** "2026-27" -> "2627": the four characters of a document number. */
export function fiscalYearCode(fiscalYear: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(fiscalYear);
  if (!m) throw new Error(`Invalid fiscal year: ${fiscalYear}`);
  return `${m[1]!.slice(2)}${m[2]}`;
}

export function formatDocumentNumber(series: DocumentSeries, fiscalYear: string, sequenceNo: number): string {
  if (!Number.isInteger(sequenceNo) || sequenceNo < 1 || sequenceNo > 999_999) {
    throw new Error(`Document sequence out of range: ${sequenceNo}`);
  }
  return `${series}/${fiscalYearCode(fiscalYear)}/${String(sequenceNo).padStart(6, '0')}`;
}

export type IssuedNumber = { fiscalYear: string; sequenceNo: number; number: string };

/**
 * Reserve the next number in a (legal entity, financial year, series). `issuedAt` is the date of the
 * EVENT the document records (delivery, return acceptance), never "now": a job that retries after
 * midnight on 31 March must still file the document under the year the event happened in.
 *
 * The counter row is an UPSERT-then-bump, so Postgres serialises concurrent callers on its primary key
 * and every caller gets a distinct, consecutive number. Call it inside the transaction that inserts
 * the document.
 */
export async function nextDocumentNumber(
  tx: Executor,
  args: { legalEntityId: string; series: DocumentSeries; issuedAt: Date },
): Promise<IssuedNumber> {
  const fiscalYear = istFiscalYear(args.issuedAt);
  await tx
    .insert(invoiceSequenceCounters)
    .values({ legalEntityId: args.legalEntityId, fiscalYear, series: args.series, lastSeq: 0 })
    .onConflictDoNothing();
  const [row] = await tx
    .update(invoiceSequenceCounters)
    .set({ lastSeq: sql`${invoiceSequenceCounters.lastSeq} + 1`, updatedAt: new Date() })
    .where(
      and(
        eq(invoiceSequenceCounters.legalEntityId, args.legalEntityId),
        eq(invoiceSequenceCounters.fiscalYear, fiscalYear),
        eq(invoiceSequenceCounters.series, args.series),
      ),
    )
    .returning({ lastSeq: invoiceSequenceCounters.lastSeq });
  if (!row) throw new Error('Failed to reserve a document number');
  return { fiscalYear, sequenceNo: row.lastSeq, number: formatDocumentNumber(args.series, fiscalYear, row.lastSeq) };
}
