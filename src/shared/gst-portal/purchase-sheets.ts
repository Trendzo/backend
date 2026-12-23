/** The buy-side sheets of the accountant's pack. */
import type { GstTable } from '@/shared/invoicing/gstr1.js';
import type { payables } from '@/shared/purchases/ledger.js';
import type { PurchaseRegister } from '@/shared/purchases/register.js';

const money = (paise: number) => paise / 100;
const amountHeader = ['Taxable', 'IGST', 'CGST', 'SGST', 'Cess'];
const amounts = (a: { taxablePaise: number; igstPaise: number; cgstPaise: number; sgstPaise: number; cessPaise: number }) =>
  [a.taxablePaise, a.igstPaise, a.cgstPaise, a.sgstPaise, a.cessPaise].map(money);

type BillRow = PurchaseRegister['bills'][number];
const lineRow = ({ bill, line }: BillRow) => [
  bill.billDate ?? '', bill.supplierName ?? '', bill.supplierGstin ?? '', bill.supplierBillNo ?? '', bill.reverseCharge ? 'Yes' : 'No',
  line.description, line.expenseCategory ?? '', line.hsn ?? '', line.qty, (line.rateBp ?? 0) / 100, ...amounts(line), line.itcStatus,
];
const lineHeader = ['Bill date', 'Supplier', 'GSTIN', 'Bill no', 'Reverse charge', 'Description', 'Expense category', 'HSN', 'Quantity', 'Rate %', ...amountHeader, 'Input credit'];

export function purchaseTables(register: PurchaseRegister, outstanding: Awaited<ReturnType<typeof payables>>, asOf: string): GstTable[] {
  return [
    { title: 'Purchase register', sheet: 'Purchases', header: lineHeader, rows: register.bills.map(lineRow) },
    {
      title: 'Purchase returns',
      sheet: 'Purchase returns',
      header: ['Return date', 'Return no', 'Their credit note', 'Supplier', 'GSTIN', 'Against bill', 'Description', 'Quantity', ...amountHeader],
      rows: register.returns.map(({ ret, amounts: a, line, bill }) => [
        ret.returnDate, ret.number, ret.supplierNoteNo ?? '', bill.supplierName ?? '', bill.supplierGstin ?? '', bill.supplierBillNo ?? '',
        line.description, a.qty, ...amounts(a),
      ]),
    },
    {
      title: 'ClosetX commission (netted from payouts)',
      sheet: 'ClosetX commission',
      header: ['Date', 'Document', 'Number', ...amountHeader],
      rows: register.commission.map((d) => [d.docDate, d.creditNote ? 'Credit note' : 'Invoice', d.docNo, ...amounts(d)]),
    },
    { title: 'Expenses', sheet: 'Expenses', header: lineHeader, rows: register.bills.filter((r) => r.line.expenseCategory).map(lineRow) },
    {
      title: `Supplier outstanding as on ${asOf}`,
      sheet: 'Outstanding',
      header: ['Supplier', 'Not due', '1-30 days', '31-60 days', '61-90 days', 'Over 90 days', 'Opening', 'Advance', 'Balance'],
      rows: outstanding.map((p) => [
        p.name,
        ...[p.notDuePaise, p.days1to30Paise, p.days31to60Paise, p.days61to90Paise, p.over90Paise, p.openingPaise, p.advancePaise, p.balancePaise].map(money),
      ]),
    },
  ];
}
