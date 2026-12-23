/**
 * TCS reconciliation for one Indian month: what ClosetX, as the e-commerce operator, collects tax at source on.
 *
 * One row per seller (GSTIN) and rate: the taxable value of their online supplies, less what was returned, and
 * the TCS on the net. It is built from the SAME lines as that seller's GSTR-1 "via marketplace" line, so the two
 * always agree, and the rate is the one in force on the date of each document (a rate change mid-month splits the
 * seller's row in two rather than applying one rate to both halves). A month of net returns gives a negative row:
 * the TCS comes back.
 */
import { db } from '@/db/client.js';
import { csvText, loadGstFacts } from '@/shared/invoicing/gstr1.js';
import { computeTcs, loadTcsSchedule, rateAt } from '@/shared/money/tcs.js';
import { istMonthRange } from '@/shared/time/ist.js';

const COLUMNS = ['seller_gstin', 'tcs_rate_bp', 'gross_taxable_value', 'returns_taxable_value', 'net_taxable_value', 'tcs'] as const;

const rupeesStr = (paise: number) => (paise / 100).toFixed(2);
const tcsOf = (netPaise: number, rateBp: number) => (netPaise < 0 ? -computeTcs(-netPaise, rateBp) : computeTcs(netPaise, rateBp));

export type TcsRow = {
  gstin: string;
  rateBp: number;
  grossPaise: number;
  returnsPaise: number;
  netPaise: number;
  tcsPaise: number;
};

/** The GSTR-8 table of a month. The admin CSV and each seller's TCS statement are both cut from it. */
export async function tcsByGstin(period: string): Promise<TcsRow[]> {
  const { start, end } = istMonthRange(period);
  const [facts, schedule] = await Promise.all([loadGstFacts({ scope: { kind: 'operator' }, start, end }), loadTcsSchedule(db)]);

  const rows = new Map<string, { gstin: string; rateBp: number; grossPaise: number; returnsPaise: number }>();
  for (const f of facts) {
    const rateBp = rateAt(schedule, f.documentDate);
    const key = `${f.sellerGstin}|${rateBp}`;
    const row = rows.get(key) ?? { gstin: f.sellerGstin, rateBp, grossPaise: 0, returnsPaise: 0 };
    rows.set(key, row);
    if (f.doc === 'invoice') row.grossPaise += f.taxablePaise;
    else row.returnsPaise += -f.taxablePaise; // a credit note's fact is negative; show the return as a positive amount
  }

  return [...rows.values()]
    .sort((a, b) => (a.gstin < b.gstin ? -1 : a.gstin > b.gstin ? 1 : a.rateBp - b.rateBp))
    .map((r) => {
      const netPaise = r.grossPaise - r.returnsPaise;
      return { ...r, netPaise, tcsPaise: tcsOf(netPaise, r.rateBp) };
    });
}

export async function generateTcsReconciliationCsv(input: { period: string }): Promise<{ buffer: Buffer; rowCount: number }> {
  const rows = await tcsByGstin(input.period);
  const lines: string[] = [COLUMNS.join(',')];
  for (const r of rows) {
    lines.push([csvText(r.gstin), String(r.rateBp), rupeesStr(r.grossPaise), rupeesStr(r.returnsPaise), rupeesStr(r.netPaise), rupeesStr(r.tcsPaise)].join(','));
  }
  return { buffer: Buffer.from(lines.join('\r\n') + '\r\n', 'utf8'), rowCount: rows.length };
}
