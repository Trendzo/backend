/**
 * The figures a retailer (or her accountant) types into GSTR-3B. Prepared for review; nothing is filed.
 *
 * Input credit is used in the order of section 49A/49B and rule 88A: integrated credit first (on integrated
 * tax, then central and state), then central on central and integrated, state on state and integrated.
 * Central never pays state nor the reverse, cess pays only cess, and reverse-charge tax is paid in cash.
 */
import { HEADS, type Claim, type Heads, type ReconRow } from './match.js';

export const zeroHeads = (): Heads => ({ taxablePaise: 0, igstPaise: 0, cgstPaise: 0, sgstPaise: 0, cessPaise: 0 });
export const addHeads = (into: Heads, more: Heads, sign: 1 | -1 = 1) => {
  for (const h of HEADS) into[h] += sign * more[h];
  return into;
};

/** What one portal document contributes: claimed now, put off, or not claimable. */
export function claimOf(row: ReconRow): { claimed: Heads; deferred: Heads; ineligible: Heads; pending: Heads } {
  const out = { claimed: zeroHeads(), deferred: zeroHeads(), ineligible: zeroHeads(), pending: zeroHeads() };
  const { line, doc, claim } = row;
  if (!line || line.reverseCharge) return out; // reverse charge is taken from the store's own bills
  const whole = addHeads(zeroHeads(), line);
  if (!line.itcAvailable || claim === 'ineligible') return { ...out, ineligible: whole };
  if (claim === 'deferred') return { ...out, deferred: whole };
  const decided: Claim | null = claim ?? (row.bucket === 'matched' ? 'books' : null);
  if (decided === 'portal') return { ...out, claimed: whole };
  if (decided !== 'books' || !doc) return { ...out, pending: whole };
  // Never more than the portal shows (section 16(2)(aa)), nor than the books allow.
  for (const h of HEADS) {
    out.claimed[h] = Math.min(line[h], doc.claimable[h]);
    if (doc.deferred) out.deferred[h] = line[h] - out.claimed[h];
    else out.ineligible[h] = line[h] - out.claimed[h] > 100 ? line[h] - out.claimed[h] : 0;
  }
  return out;
}

export type TaxHeads = { igstPaise: number; cgstPaise: number; sgstPaise: number; cessPaise: number };

export function setOff(liability: TaxHeads, credit: TaxHeads) {
  const due = { ...liability };
  const left = { ...credit };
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
  rows: ReconRow[];
}) {
  const itc = zeroHeads();
  const deferred = zeroHeads();
  const ineligible = zeroHeads();
  const pending = zeroHeads();
  for (const row of input.rows) {
    const sign = row.line?.docType === 'credit_note' ? -1 : 1;
    const part = claimOf(row);
    addHeads(itc, part.claimed, sign);
    addHeads(deferred, part.deferred, sign);
    addHeads(ineligible, part.ineligible, sign);
    addHeads(pending, part.pending, sign);
  }
  const credit = addHeads(addHeads(zeroHeads(), itc), input.reverseCharge.credit);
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
    creditCarriedForward: set.carried,
    cashPayable: {
      igstPaise: set.cash.igstPaise + rcm.igstPaise,
      cgstPaise: set.cash.cgstPaise + rcm.cgstPaise,
      sgstPaise: set.cash.sgstPaise + rcm.sgstPaise,
      cessPaise: set.cash.cessPaise + rcm.cessPaise,
    },
  };
}
