/**
 * TDS deducted under 194-O in a period, per seller, from the payout lines it was deducted on. The data for
 * the seller's quarterly statement and for ClosetX's 26Q working. Form 16A itself comes from TRACES.
 */
import { and, eq, gte, lt, gt, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { payoutOrders, payouts, retailerStores } from '@/db/schema/index.js';
import { csvText } from '@/shared/invoicing/gstr1.js';

export type TdsDeduction = {
  storeId: string;
  legalName: string;
  pan: string | null;
  rateBp: number;
  orderCount: number;
  salesPaise: number;
  tdsPaise: number;
};

export async function tdsDeductions(input: { start: Date; end: Date; storeId?: string }): Promise<TdsDeduction[]> {
  const rows = await db
    .select({
      storeId: payoutOrders.storeId,
      legalName: sql<string>`coalesce(${retailerStores.registeredName}, ${retailerStores.legalName})`,
      pan: retailerStores.pan,
      rateBp: payoutOrders.tdsRateBpSnap,
      orderCount: sql<string>`count(*)`,
      salesPaise: sql<string>`sum(${payoutOrders.tdsBasePaise})`,
      tdsPaise: sql<string>`sum(${payoutOrders.tdsPaise})`,
    })
    .from(payoutOrders)
    .innerJoin(payouts, eq(payouts.id, payoutOrders.payoutId))
    .innerJoin(retailerStores, eq(retailerStores.id, payoutOrders.storeId))
    .where(
      and(
        gte(payouts.cycleEnd, input.start),
        lt(payouts.cycleEnd, input.end),
        gt(payoutOrders.tdsPaise, 0n),
        input.storeId ? eq(payoutOrders.storeId, input.storeId) : undefined,
      ),
    )
    .groupBy(payoutOrders.storeId, retailerStores.registeredName, retailerStores.legalName, retailerStores.pan, payoutOrders.tdsRateBpSnap)
    .orderBy(retailerStores.legalName, payoutOrders.tdsRateBpSnap);
  return rows.map((r) => ({
    ...r,
    orderCount: Number(r.orderCount),
    salesPaise: Number(r.salesPaise),
    tdsPaise: Number(r.tdsPaise),
  }));
}

export function tdsCsv(rows: readonly TdsDeduction[]): Buffer {
  const lines = ['seller_name,pan,tds_rate_bp,orders,amount_paid,tds'];
  for (const r of rows) {
    lines.push(
      [csvText(r.legalName), csvText(r.pan ?? 'NO PAN'), r.rateBp, r.orderCount, (r.salesPaise / 100).toFixed(2), (r.tdsPaise / 100).toFixed(2)].join(','),
    );
  }
  return Buffer.from(lines.join('\r\n') + '\r\n', 'utf8');
}
