/**
 * §18 — TCS reconciliation CSV. Period = an Indian calendar month, YYYY-MM.
 * One row per tax_invoice / supplementary_invoice with TCS > 0 in the period.
 */
import { and, gt, gte, inArray, lt } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { invoices } from '@/db/schema/index.js';
import { csvText } from '@/shared/invoicing/gstr1.js';
import { istDate, istMonthRange } from '@/shared/time/ist.js';

const COLUMNS = [
  'invoice_kind',
  'invoice_number',
  'invoice_date',
  'order_id',
  'store_gstin',
  'store_state_code',
  'consumer_name',
  'tax_split_kind',
  'taxable_value',
  'tcs_rate_bp',
  'tcs_paise',
  'grand_total',
] as const;

const rupeesStr = (paise: number) => (paise / 100).toFixed(2);

export async function generateTcsReconciliationCsv(input: {
  period: string;
}): Promise<{ buffer: Buffer; rowCount: number }> {
  const { start, end } = istMonthRange(input.period);

  const rows = await db
    .select()
    .from(invoices)
    .where(
      and(
        inArray(invoices.kind, ['tax_invoice', 'supplementary_invoice']),
        gte(invoices.issuedAt, start),
        lt(invoices.issuedAt, end),
        gt(invoices.tcsPaise, 0),
      ),
    );

  const lines: string[] = [COLUMNS.join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.kind,
        csvText(r.invoiceNumber),
        r.issuedAt ? istDate(r.issuedAt) : '',
        r.orderId,
        r.storeGstinSnap,
        r.storeStateCodeSnap,
        csvText(r.consumerNameSnap),
        r.taxSplitKind,
        rupeesStr(r.taxableValuePaise),
        String(r.tcsRateBpSnap),
        rupeesStr(r.tcsPaise),
        rupeesStr(r.grandTotalPaise),
      ].join(','),
    );
  }
  const csv = lines.join('\r\n') + '\r\n';
  return { buffer: Buffer.from(csv, 'utf8'), rowCount: rows.length };
}
