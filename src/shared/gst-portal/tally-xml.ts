/**
 * Vouchers for Tally's XML import. Ledger names are plain defaults an accountant can map or rename in Tally; the
 * masters are sent first so an import into a fresh company does not fail on a missing ledger.
 *
 * Tally's signs: a debit is "deemed positive" and carries a negative amount; a credit the reverse.
 */
import type { GstFact } from '@/shared/invoicing/gstr1.js';
import type { PurchaseRegister } from '@/shared/purchases/register.js';
import { istDate } from '@/shared/time/ist.js';

type Group = 'Sales Accounts' | 'Purchase Accounts' | 'Duties & Taxes' | 'Sundry Debtors' | 'Sundry Creditors' | 'Indirect Expenses';
/** Paise: positive is a debit, negative a credit. */
type Entry = { ledger: string; group: Group; paise: number };
export type Voucher = { type: 'Sales' | 'Credit Note' | 'Purchase' | 'Debit Note'; number: string; date: string; narration: string; entries: Entry[] };

type Tax = { cgstPaise: number; sgstPaise: number; igstPaise: number; cessPaise?: number };
const HEADS = [['cgstPaise', 'CGST'], ['sgstPaise', 'SGST'], ['igstPaise', 'IGST'], ['cessPaise', 'Cess']] as const;
const taxEntries = (side: 'Input' | 'Output', tax: Tax, sign: 1 | -1): Entry[] =>
  HEADS.map(([key, head]) => ({ ledger: `${side} ${head}`, group: 'Duties & Taxes' as const, paise: sign * (tax[key] ?? 0) }));

const groupBy = <T>(rows: T[], key: (row: T) => string) => {
  const out = new Map<string, T[]>();
  for (const row of rows) out.set(key(row), [...(out.get(key(row)) ?? []), row]);
  return [...out.values()];
};

/** One entry per ledger, nothing empty, and whatever the printed total differs by named for what it is. */
function balanced(entries: Entry[]): Entry[] {
  const merged = new Map<string, Entry>();
  for (const e of entries) {
    const seen = merged.get(e.ledger);
    merged.set(e.ledger, seen ? { ...seen, paise: seen.paise + e.paise } : e);
  }
  const rest = -[...merged.values()].reduce((n, e) => n + e.paise, 0);
  const out = [...merged.values()];
  // Documents are sums of their lines up to a rupee of rounding. Anything more is a fault to surface, not to book.
  if (Math.abs(rest) > 100) throw new Error(`Voucher does not balance: ${rest} paise over (${out.map((e) => e.ledger).join(', ')})`);
  if (rest !== 0) out.push({ ledger: 'Round Off', group: 'Indirect Expenses', paise: rest });
  return out.filter((e) => e.paise !== 0);
}

export function salesVouchers(facts: GstFact[]): Voucher[] {
  return groupBy(facts, (f) => `${f.doc}:${f.documentNumber}`).map((lines) => {
    const first = lines[0]!;
    const note = first.doc === 'credit_note';
    // A note's line figures are already negative; only its party total is stored positive.
    const sign = note ? -1 : 1;
    const party = first.buyerGstin ? `B2B ${first.buyerGstin}` : first.channel === 'counter' ? 'Counter Sales' : 'ClosetX Marketplace';
    return {
      type: note ? 'Credit Note' : 'Sales',
      number: first.documentNumber,
      date: istDate(first.documentDate),
      narration: note ? `Against ${first.parentNumber ?? ''}` : `${first.channel} sale`,
      entries: balanced([
        { ledger: party, group: 'Sundry Debtors', paise: sign * first.documentValuePaise },
        ...lines.flatMap((f): Entry[] => [
          { ledger: 'Sales', group: 'Sales Accounts', paise: -f.taxablePaise },
          ...taxEntries('Output', f, -1),
        ]),
      ]),
    };
  });
}

type BillRow = PurchaseRegister['bills'][number];

/** One bill (or return) as entries: what was bought, the tax that can be claimed, and who is owed. */
function buyEntries(bill: BillRow['bill'], rows: Array<{ line: BillRow['line']; amounts: Tax & { taxablePaise: number } }>, sign: 1 | -1, owed: number): Entry[] {
  const entries: Entry[] = [{ ledger: bill.supplierName ?? 'Cash Purchases', group: 'Sundry Creditors', paise: -sign * owed }];
  for (const { line, amounts } of rows) {
    const tax = amounts.cgstPaise + amounts.sgstPaise + amounts.igstPaise + (amounts.cessPaise ?? 0);
    const claimable = line.itcStatus !== 'ineligible';
    entries.push({
      ledger: line.expenseCategory ? `Expense - ${line.expenseCategory}` : 'Purchases',
      group: line.expenseCategory ? 'Indirect Expenses' : 'Purchase Accounts',
      paise: sign * (amounts.taxablePaise + (claimable ? 0 : tax)),
    });
    if (claimable) entries.push(...taxEntries('Input', amounts, sign));
    // Under reverse charge the supplier is not owed the tax: the store owes it to the government.
    if (bill.reverseCharge) entries.push({ ledger: 'Reverse Charge Payable', group: 'Duties & Taxes', paise: -sign * tax });
  }
  return balanced(entries);
}

export function purchaseVouchers(register: PurchaseRegister): Voucher[] {
  return [
    ...register.commission.map(commissionVoucher),
    ...groupBy(register.bills, (r) => r.bill.id).map((rows): Voucher => {
      const bill = rows[0]!.bill;
      return {
        type: 'Purchase',
        number: bill.supplierBillNo ?? bill.id,
        date: bill.billDate!,
        narration: bill.note ?? '',
        entries: buyEntries(bill, rows.map((r) => ({ line: r.line, amounts: r.line })), 1, bill.payablePaise),
      };
    }),
    ...groupBy(register.returns, (r) => r.ret.id).map((rows): Voucher => {
      const { ret, bill } = rows[0]!;
      return {
        type: 'Debit Note',
        number: ret.number,
        date: ret.returnDate,
        narration: `Return against ${bill.supplierBillNo ?? bill.id}`,
        entries: buyEntries(bill, rows.map((r) => ({ line: r.line, amounts: r.amounts })), -1, ret.payableReductionPaise),
      };
    }),
  ];
}

function commissionVoucher(d: PurchaseRegister['commission'][number]): Voucher {
  const sign = d.creditNote ? -1 : 1;
  return {
    type: d.creditNote ? 'Debit Note' : 'Purchase',
    number: d.docNo,
    date: d.docDate,
    narration: 'Platform commission, netted from payouts',
    entries: balanced([
      { ledger: 'ClosetX', group: 'Sundry Creditors', paise: -sign * (d.taxablePaise + d.cgstPaise + d.sgstPaise + d.igstPaise) },
      { ledger: 'ClosetX Commission', group: 'Indirect Expenses', paise: sign * d.taxablePaise },
      ...taxEntries('Input', d, sign),
    ]),
  };
}

const escape = (text: string) =>
  text.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!)
    // XML 1.0 forbids most control characters outright, escaped or not.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ');

const rupees = (paise: number) => (paise / 100).toFixed(2);

export function buildTallyXml(vouchers: Voucher[]): string {
  const ledgers = new Map(vouchers.flatMap((v) => v.entries.map((e) => [e.ledger, e.group] as const)));
  const masters = [...ledgers].map(
    ([name, group]) => `<LEDGER NAME="${escape(name)}" ACTION="Create"><NAME>${escape(name)}</NAME><PARENT>${escape(group)}</PARENT></LEDGER>`,
  );
  const messages = vouchers.map((v) => {
    const entries = v.entries.map(
      (e) =>
        `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${escape(e.ledger)}</LEDGERNAME><ISDEEMEDPOSITIVE>${e.paise > 0 ? 'Yes' : 'No'}</ISDEEMEDPOSITIVE><AMOUNT>${rupees(-e.paise)}</AMOUNT></ALLLEDGERENTRIES.LIST>`,
    );
    return `<VOUCHER VCHTYPE="${v.type}" ACTION="Create"><DATE>${v.date.replaceAll('-', '')}</DATE><VOUCHERTYPENAME>${v.type}</VOUCHERTYPENAME><VOUCHERNUMBER>${escape(v.number)}</VOUCHERNUMBER><NARRATION>${escape(v.narration)}</NARRATION>${entries.join('')}</VOUCHER>`;
  });
  const wrap = (items: string[]) => items.map((x) => `<TALLYMESSAGE xmlns:UDF="TallyUDF">${x}</TALLYMESSAGE>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>All Masters</REPORTNAME></REQUESTDESC><REQUESTDATA>
${wrap([...masters, ...messages])}
</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>
`;
}
