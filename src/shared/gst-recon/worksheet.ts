/**
 * The figures a retailer (or her accountant) types into GSTR-3B. Prepared for review; nothing is filed.
 *
 * Input credit is used in the order of section 49A/49B and rule 88A: integrated credit first (on integrated
 * tax, then central and state), then central on central and integrated, state on state and integrated.
 * Central never pays state nor the reverse, cess pays only cess, and reverse-charge tax is paid in cash.
 */
import { HEADS, TOLERANCE_PAISE, type Claim, type Heads, type ReconRow } from './match.js';

export const zeroHeads = (): Heads => ({ taxablePaise: 0, igstPaise: 0, cgstPaise: 0, sgstPaise: 0, cessPaise: 0 });
export const addHeads = (into: Heads, more: Heads, sign: 1 | -1 = 1) => {
  for (const h of HEADS) into[h] += sign * more[h];
  return into;
};

/** What one portal document contributes: claimable now, put off, or not claimable. Amounts are unsigned. */
export function claimOf(row: ReconRow): { claimed: Heads; deferred: Heads; ineligible: Heads; pending: Heads } {
  const out = { claimed: zeroHeads(), deferred: zeroHeads(), ineligible: zeroHeads(), pending: zeroHeads() };
  const { line, doc, claim } = row;
  if (!line || line.reverseCharge) return out; // reverse charge is taken from the store's own bills
  const whole = addHeads(zeroHeads(), line);
  if (!line.itcAvailable || claim === 'ineligible') return { ...out, ineligible: whole };
  if (claim === 'deferred') return { ...out, deferred: whole };
  if (claim === 'portal') return { ...out, claimed: whole };

  if (line.docType === 'credit_note') {
    // A supplier's credit note takes credit back whether or not the store has entered it: all of it, less what
    // the store never could claim. Taking back less than that has to be decided, not assumed.
    for (const h of HEADS) {
      const never = doc ? doc[h] - doc.claimable[h] : 0;
      out.claimed[h] = claim === 'books' && doc ? Math.min(line[h], doc.claimable[h]) : Math.max(0, line[h] - never);
    }
    return out;
  }

  const decided: Claim | null = claim ?? (row.bucket === 'matched' ? 'books' : null);
  if (decided !== 'books' || !doc) return { ...out, pending: whole };
  // Never more than the portal shows (section 16(2)(aa)), nor than the books allow.
  for (const h of HEADS) {
    out.claimed[h] = Math.min(line[h], doc.claimable[h]);
    const rest = line[h] - out.claimed[h];
    if (doc.deferred) out.deferred[h] = rest;
    else out.ineligible[h] = rest > TOLERANCE_PAISE ? rest : 0;
  }
  return out;
}

const signOf = (row: ReconRow) => (row.line?.docType === 'credit_note' ? -1 : 1);

/** The credit each portal document stands at today, signed, under the keys it has ever had. */
export type Claims = Record<string, Heads>;

/** The last month whose return can still take credit of a financial year: October of the following one. */
export const lastClaimPeriod = (fiscalYear: string) => `${Number(fiscalYear.slice(0, 4)) + 1}-10`;

/**
 * What a month's return takes: for every document up to that month, what it stands at now less what earlier
 * filed returns already took. So credit that arrives late (a bill entered afterwards, a deferral released)
 * lands in the month being prepared, and an amendment lands as its difference.
 */
export function claimsFor(period: string, rows: ReconRow[], filed: Claims[]): Claims {
  const out: Claims = {};
  for (const row of rows) {
    const { line } = row;
    if (!line || line.period > period) continue;
    const delta = addHeads(zeroHeads(), claimOf(row).claimed, signOf(row));
    for (const key of [line.key, ...(line.replaces ?? [])]) for (const month of filed) if (month[key]) addHeads(delta, month[key]!, -1);
    // Past the time limit nothing more can be taken; taking credit back is still due.
    if (period > lastClaimPeriod(line.fiscalYear)) for (const h of HEADS) delta[h] = Math.min(delta[h], 0);
    if (HEADS.some((h) => delta[h] !== 0)) out[line.key] = delta;
  }
  return out;
}

export type TaxHeads = { igstPaise: number; cgstPaise: number; sgstPaise: number; cessPaise: number };

export function setOff(liability: TaxHeads, credit: TaxHeads) {
  const due = { ...liability };
  const left = { ...credit };
  // Net credit taken back (more reversed than earned) is tax owed under that head.
  for (const h of ['igstPaise', 'cgstPaise', 'sgstPaise', 'cessPaise'] as const) {
    if (left[h] < 0) {
      due[h] -= left[h];
      left[h] = 0;
    }
  }
  const used = { igst: { igst: 0, cgst: 0, sgst: 0 }, cgst: { cgst: 0, igst: 0 }, sgst: { sgst: 0, igst: 0 }, cess: 0 };
  const use = (from: 'igstPaise' | 'cgstPaise' | 'sgstPaise' | 'cessPaise', on: keyof TaxHeads, limit = Number.MAX_SAFE_INTEGER) => {
    const amount = Math.max(0, Math.min(left[from], due[on], limit));
    left[from] -= amount;
    due[on] -= amount;
    return amount;
  };
  used.igst.igst = use('igstPaise', 'igstPaise');
  // Spend integrated credit first where a head's own credit will fall short, so none is stranded.
  used.igst.cgst = use('igstPaise', 'cgstPaise', due.cgstPaise - left.cgstPaise);
  used.igst.sgst = use('igstPaise', 'sgstPaise', due.sgstPaise - left.sgstPaise);
  used.igst.cgst += use('igstPaise', 'cgstPaise');
  used.igst.sgst += use('igstPaise', 'sgstPaise');
  used.cgst.cgst = use('cgstPaise', 'cgstPaise');
  used.cgst.igst = use('cgstPaise', 'igstPaise');
  used.sgst.sgst = use('sgstPaise', 'sgstPaise');
  used.sgst.igst = use('sgstPaise', 'igstPaise');
  used.cess = use('cessPaise', 'cessPaise');
  return { used, cash: due, carried: left };
}

export function buildWorksheet(input: {
  outward: Heads;
  nilRatedPaise: number;
  reverseCharge: { liability: Heads; credit: Heads };
  /** This month's documents, for what is waiting or not claimable. */
  rows: ReconRow[];
  /** The credit this return takes, from `claimsFor`. */
  claims: Claims;
  /** Credit the previous month's return left unused. */
  opening: TaxHeads;
}) {
  const itc = Object.values(input.claims).reduce((into, c) => addHeads(into, c), zeroHeads());
  const deferred = zeroHeads();
  const ineligible = zeroHeads();
  const pending = zeroHeads();
  for (const row of input.rows) {
    const sign = signOf(row);
    const part = claimOf(row);
    addHeads(deferred, part.deferred, sign);
    addHeads(ineligible, part.ineligible, sign);
    addHeads(pending, part.pending, sign);
  }
  const credit = addHeads(addHeads(zeroHeads(), itc), input.reverseCharge.credit);
  addHeads(credit, { taxablePaise: 0, ...input.opening });
  const set = setOff(input.outward, credit);
  const rcm = input.reverseCharge.liability;
  return {
    outwardTaxable: input.outward,
    outwardNilRatedPaise: input.nilRatedPaise,
    inwardReverseCharge: rcm,
    itcReverseCharge: input.reverseCharge.credit,
    itcAllOther: itc,
    itcDeferred: deferred,
    itcIneligible: ineligible,
    itcPending: pending,
    utilisation: set.used,
    openingCredit: input.opening,
    creditCarriedForward: set.carried,
    cashPayable: {
      igstPaise: set.cash.igstPaise + rcm.igstPaise,
      cgstPaise: set.cash.cgstPaise + rcm.cgstPaise,
      sgstPaise: set.cash.sgstPaise + rcm.sgstPaise,
      cessPaise: set.cash.cessPaise + rcm.cessPaise,
    },
  };
}
