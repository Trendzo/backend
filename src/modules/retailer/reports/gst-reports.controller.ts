/**
 * GST filing-support reports for ONE seller, all built from the same place: the lines of the seller's issued
 * documents (`shared/invoicing/gstr1.ts`). An invoice adds, a credit note subtracts, so every figure here equals
 * what the seller's own invoices and credit notes say, and the two views below can never disagree with the return.
 *
 * Periods are Indian calendar months (`period=YYYY-MM`) or an explicit `since`/`until` range; the default is the
 * current month in India. Money is integer paise.
 */
import { eq } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { retailerAccounts } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { createGstExport, listGstExports } from '@/shared/gst-portal/export-pack.js';
import { buildGstr1ForPeriod, gstr1ToCsv, loadGstFacts, type GstFact } from '@/shared/invoicing/gstr1.js';
import { wrapReport } from '@/shared/reports/meta.js';
import { istMonthRange, istYearMonth } from '@/shared/time/ist.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';

type Auth = AccessTokenPayload;
type Channel = 'all' | 'pos' | 'online';

export type GstPeriodQuery = {
  period?: string | undefined;
  since?: string | undefined;
  until?: string | undefined;
  channel?: Channel | undefined;
};

async function getStoreId(retailerId: string): Promise<string> {
  const retailer = await db.query.retailerAccounts.findFirst({ where: eq(retailerAccounts.id, retailerId) });
  if (!retailer?.storeId) throw new AppError(404, ErrorCode.NotFound, 'Store not found');
  return retailer.storeId;
}

const currentPeriod = () => {
  const { year, month } = istYearMonth(new Date());
  return `${year}-${String(month).padStart(2, '0')}`;
};

/** [start, end) for a report: a month on the Indian calendar, or an explicit range. */
function resolveRange(query: GstPeriodQuery): { start: Date; end: Date } {
  if (query.period) return istMonthRange(query.period);
  if (query.since || query.until) {
    const start = query.since ? new Date(query.since) : istMonthRange(currentPeriod()).start;
    const end = query.until ? new Date(query.until) : new Date();
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      throw new AppError(400, ErrorCode.ValidationError, 'Invalid since/until date');
    }
    return { start, end };
  }
  return istMonthRange(currentPeriod());
}

const inChannel = (f: GstFact, channel: Channel) =>
  channel === 'all' || (channel === 'pos' ? f.channel === 'counter' : f.channel === 'online');

type Fold = { qty: number; taxableValuePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number; taxPaise: number };
const emptyFold = (): Fold => ({ qty: 0, taxableValuePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, taxPaise: 0 });
function addTo(row: Fold, f: GstFact) {
  row.qty += f.qty;
  row.taxableValuePaise += f.taxablePaise;
  row.cgstPaise += f.cgstPaise;
  row.sgstPaise += f.sgstPaise;
  row.igstPaise += f.igstPaise;
  row.taxPaise += f.cgstPaise + f.sgstPaise + f.igstPaise;
}

async function factsFor(auth: Auth, query: GstPeriodQuery) {
  const storeId = await getStoreId(auth.sub);
  const { start, end } = resolveRange(query);
  const channel: Channel = query.channel ?? 'all';
  const facts = (await loadGstFacts({ scope: { kind: 'seller', storeId }, start, end })).filter((f) => inChannel(f, channel));
  return { facts, start, end, channel };
}

/** Liability summary: per-rate slab (net of credit notes), B2B/B2C split of invoices, credit notes, totals. */
export async function getGstSummary(input: { auth: Auth; query: GstPeriodQuery }) {
  const { facts, start, end, channel } = await factsFor(input.auth, input.query);

  const rates = new Map<number, Fold>();
  const totals = emptyFold();
  const b2b = { taxableValuePaise: 0, taxPaise: 0, saleCount: 0 };
  const b2c = { taxableValuePaise: 0, taxPaise: 0, saleCount: 0 };
  const noteTotals = { taxableValuePaise: 0, taxPaise: 0 };
  const invoiceDocs = { b2b: new Set<string>(), b2c: new Set<string>() };
  const noteDocs = new Set<string>();

  for (const f of facts) {
    const slab = rates.get(f.rateBp) ?? emptyFold();
    rates.set(f.rateBp, slab);
    addTo(slab, f);
    addTo(totals, f);
    const tax = f.cgstPaise + f.sgstPaise + f.igstPaise;
    if (f.doc === 'credit_note') {
      noteTotals.taxableValuePaise += -f.taxablePaise;
      noteTotals.taxPaise += -tax;
      noteDocs.add(f.documentNumber);
    } else {
      const side = f.buyerGstin ? b2b : b2c;
      side.taxableValuePaise += f.taxablePaise;
      side.taxPaise += tax;
      invoiceDocs[f.buyerGstin ? 'b2b' : 'b2c'].add(f.documentNumber);
    }
  }
  b2b.saleCount = invoiceDocs.b2b.size;
  b2c.saleCount = invoiceDocs.b2c.size;

  const byRate = [...rates.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([gstRateBp, fold]) => ({ ratePct: gstRateBp / 100, gstRateBp, ...fold }));

  return ok(
    wrapReport({
      period: { since: start.toISOString(), until: end.toISOString() },
      channel,
      basis: 'invoices less credit notes',
      byRate,
      supplyType: { b2b, b2c },
      creditNotes: { ...noteTotals, count: noteDocs.size },
      totals: {
        taxableValuePaise: totals.taxableValuePaise,
        cgstPaise: totals.cgstPaise,
        sgstPaise: totals.sgstPaise,
        igstPaise: totals.igstPaise,
        taxPaise: totals.taxPaise,
      },
    }),
  );
}

/** HSN-wise summary (GSTR-1 Table 12): one row per (HSN, rate), net of credit notes. */
export async function getGstHsnSummary(input: { auth: Auth; query: GstPeriodQuery }) {
  const { facts, start, end, channel } = await factsFor(input.auth, input.query);
  const rows = new Map<string, Fold & { hsn: string; gstRateBp: number }>();
  for (const f of facts) {
    const key = `${f.hsn}|${f.rateBp}`;
    const row = rows.get(key) ?? { hsn: f.hsn, gstRateBp: f.rateBp, ...emptyFold() };
    rows.set(key, row);
    addTo(row, f);
  }
  const out = [...rows.values()]
    .sort((a, b) => (a.hsn < b.hsn ? -1 : a.hsn > b.hsn ? 1 : a.gstRateBp - b.gstRateBp))
    .map((r) => ({
      hsn: r.hsn,
      ratePct: r.gstRateBp / 100,
      totalQty: r.qty,
      taxableValuePaise: r.taxableValuePaise,
      cgstPaise: r.cgstPaise,
      sgstPaise: r.sgstPaise,
      igstPaise: r.igstPaise,
      taxPaise: r.taxPaise,
    }));
  return ok(wrapReport({ period: { since: start.toISOString(), until: end.toISOString() }, channel, rows: out }));
}

/** The full GSTR-1 for one month or quarter, as tables. */
export async function getGstr1(input: { auth: Auth; period: string }) {
  const storeId = await getStoreId(input.auth.sub);
  const r = await buildGstr1ForPeriod({ scope: { kind: 'seller', storeId }, period: input.period });
  return ok(wrapReport({ period: input.period, ...r }));
}

/** The same return as one CSV a bookkeeper can open or upload from. */
export async function getGstr1Csv(input: { auth: Auth; period: string }) {
  const storeId = await getStoreId(input.auth.sub);
  const r = await buildGstr1ForPeriod({ scope: { kind: 'seller', storeId }, period: input.period });
  return gstr1ToCsv(input.period, r);
}

/** Builds the CA export pack for one period and keeps it in the history. */
export async function createExport(input: { auth: Auth; period: string }) {
  const storeId = await getStoreId(input.auth.sub);
  return ok(await createGstExport({ scope: { kind: 'seller', storeId }, period: input.period, actor: input.auth }));
}

export async function listExports(input: { auth: Auth }) {
  const storeId = await getStoreId(input.auth.sub);
  return ok(await listGstExports({ kind: 'seller', storeId }));
}
