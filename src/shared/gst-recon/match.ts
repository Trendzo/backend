/**
 * Sets the portal's documents against the store's own. Pure: the buckets are computed every time they are read,
 * so posting or returning a bill changes them at once. Only the retailer's decisions are stored.
 */
import type { TwoBLine } from '@/shared/gst-portal/gstr2b.js';

export type BookKind = 'purchase_bill' | 'purchase_return' | 'commission_invoice' | 'commission_note';
export type Heads = { taxablePaise: number; igstPaise: number; cgstPaise: number; sgstPaise: number; cessPaise: number };
export const HEADS = ['taxablePaise', 'igstPaise', 'cgstPaise', 'sgstPaise', 'cessPaise'] as const;

export type BookDoc = Heads & {
  kind: BookKind;
  id: string;
  ctin: string;
  supplierName: string;
  /** Null when the supplier's number for it was not recorded: only a manual link can match it. */
  docNoNorm: string | null;
  docNo: string;
  fiscalYear: string;
  docDate: string;
  creditNote: boolean;
  /** The part the store may claim now (its own input-credit marks), and whether any part is put off. */
  claimable: Heads;
  deferred: boolean;
};

export type PortalLine = TwoBLine & {
  period: string;
  key: string;
  /** Keys of the documents this one amends away: credit already taken under them counts towards it. */
  replaces?: string[];
};
/** `portal`: take the portal's figure. `books`: take the store's, never more than the portal's. */
export type Claim = 'portal' | 'books' | 'ineligible' | 'deferred';
export type Decision = { lineKey: string; linkKind: BookKind | null; linkId: string | null; claim: Claim | null; note: string | null };

export type Bucket = 'matched' | 'partial' | 'missing_in_books' | 'missing_in_portal';
export type ReconRow = {
  bucket: Bucket;
  line: PortalLine | null;
  doc: BookDoc | null;
  /** Portal minus books, for the heads that differ by more than the tolerance; and `date`. */
  differences: Partial<Record<(typeof HEADS)[number], number>> & { date?: true };
  suggestion: { kind: BookKind; id: string; docNo: string; why: 'number' | 'gstin' } | null;
  claim: Claim | null;
  note: string | null;
  /** The pairing is the retailer's own, so it can be undone. */
  linked: boolean;
};

/** Rounding between two billing programs; per tax head. */
export const TOLERANCE_PAISE = 100;

export const lineKey = (l: Pick<TwoBLine, 'ctin' | 'docNoNorm' | 'fiscalYear' | 'docType'>) =>
  `${l.ctin}|${l.docType === 'credit_note' ? 'C' : 'I'}|${l.docNoNorm}|${l.fiscalYear}`;

const exactKey = (ctin: string, creditNote: boolean, docNoNorm: string, fy: string) => `${ctin}|${creditNote ? 'C' : 'I'}|${docNoNorm}|${fy}`;

/** Whether two strings are within `max` single-character edits. */
function within(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row.push(Math.min(previous[j]! + 1, row[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    previous = row;
  }
  return previous[b.length]! <= max;
}

/** An amendment replaces the document it names, whichever period the original came in. */
export function withoutAmended(lines: PortalLine[]): PortalLine[] {
  const replaced = new Set(
    lines.flatMap((l) =>
      l.section.endsWith('a') ? [exactKey(l.ctin, l.docType === 'credit_note', l.originalDocNoNorm ?? l.docNoNorm, l.fiscalYear)] : [],
    ),
  );
  const latest = new Map<string, PortalLine>();
  const gone = new Map<string, string[]>();
  for (const l of [...lines].sort((a, b) => a.period.localeCompare(b.period) || Number(a.section.endsWith('a')) - Number(b.section.endsWith('a')))) {
    if (!l.section.endsWith('a')) {
      if (!replaced.has(l.key)) latest.set(l.key, l);
      continue;
    }
    const original = exactKey(l.ctin, l.docType === 'credit_note', l.originalDocNoNorm ?? l.docNoNorm, l.fiscalYear);
    const replaces = [...new Set([...(gone.get(original) ?? []), ...(original === l.key ? [] : [original])])];
    gone.set(l.key, replaces);
    latest.delete(original);
    latest.set(l.key, { ...l, replaces });
  }
  return [...latest.values()];
}

function compare(line: PortalLine, doc: BookDoc): ReconRow['differences'] {
  const out: ReconRow['differences'] = {};
  for (const head of HEADS) {
    const diff = line[head] - doc[head];
    if (Math.abs(diff) > TOLERANCE_PAISE) out[head] = diff;
  }
  if (line.docDate !== doc.docDate) out.date = true;
  return out;
}

export function reconcile(allLines: PortalLine[], docs: BookDoc[], decisions: Decision[]): ReconRow[] {
  const lines = withoutAmended(allLines);
  const decisionOf = new Map(decisions.map((d) => [d.lineKey, d]));
  const free = new Map(docs.map((d) => [`${d.kind}:${d.id}`, d]));
  const take = (kind: BookKind, id: string) => {
    const doc = free.get(`${kind}:${id}`) ?? null;
    free.delete(`${kind}:${id}`);
    return doc;
  };
  const paired = new Map<string, BookDoc>();
  const manual = new Set<string>();
  // The retailer's own links come first, so an automatic match can never take a linked document.
  for (const l of lines) {
    const d = decisionOf.get(l.key);
    if (d?.linkKind && d.linkId) {
      const doc = take(d.linkKind, d.linkId);
      if (doc) {
        paired.set(l.key, doc);
        manual.add(l.key);
      }
    }
  }
  const byKey = new Map<string, BookDoc>();
  for (const d of free.values()) if (d.docNoNorm) byKey.set(exactKey(d.ctin, d.creditNote, d.docNoNorm, d.fiscalYear), d);
  for (const l of lines) {
    if (paired.has(l.key)) continue;
    const doc = byKey.get(l.key);
    if (doc && take(doc.kind, doc.id)) paired.set(l.key, doc);
  }

  const rows: ReconRow[] = lines.map((l) => {
    const doc = paired.get(l.key) ?? null;
    const d = decisionOf.get(l.key);
    const differences = doc ? compare(l, doc) : {};
    let suggestion: ReconRow['suggestion'] = null;
    if (!doc) {
      for (const other of free.values()) {
        if (other.creditNote !== (l.docType === 'credit_note') || !other.docNoNorm) continue;
        const why =
          other.ctin === l.ctin && within(other.docNoNorm, l.docNoNorm, 1)
            ? ('number' as const)
            : other.docNoNorm === l.docNoNorm && within(other.ctin, l.ctin, 2)
              ? ('gstin' as const)
              : null;
        if (why) {
          suggestion = { kind: other.kind, id: other.id, docNo: other.docNo, why };
          break;
        }
      }
    }
    return {
      bucket: !doc ? 'missing_in_books' : Object.keys(differences).length ? 'partial' : 'matched',
      line: l,
      doc,
      differences,
      suggestion,
      claim: d?.claim ?? null,
      note: d?.note ?? null,
      linked: manual.has(l.key),
    };
  });
  for (const doc of free.values()) {
    rows.push({ bucket: 'missing_in_portal', line: null, doc, differences: {}, suggestion: null, claim: null, note: null, linked: false });
  }
  return rows;
}
