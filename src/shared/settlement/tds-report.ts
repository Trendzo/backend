/**
 * TDS deducted under 194-O in a period, per seller, from the payout lines it was deducted on. The data for
 * the seller's quarterly statement and for ClosetX's 26Q working. Form 16A itself comes from TRACES.
 */
import { and, eq, gte, lt, gt, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { payoutOrders, retailerStores } from '@/db/schema/index.js';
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
  const sales = sql`CASE ${payoutOrders.tdsBaseSnap}
    WHEN 'gross' THEN ${payoutOrders.grossPaise} - ${payoutOrders.feesWithheldPaise} - ${payoutOrders.returnedItemsPaise} + ${payoutOrders.reimbursementPaise}
    ELSE ${payoutOrders.tdsPaise} * 10000 / ${payoutOrders.tdsRateBpSnap} END`;
  const rows = await db
    .select({
      storeId: payoutOrders.storeId,
      legalName: retailerStores.legalName,
      pan: retailerStores.pan,
      rateBp: payoutOrders.tdsRateBpSnap,
      orderCount: sql<string>`count(*)`,
      salesPaise: sql<string>`coalesce(sum(${sales}), 0)`,
      tdsPaise: sql<string>`sum(${payoutOrders.tdsPaise})`,
    })
    .from(payoutOrders)
    .innerJoin(retailerStores, eq(retailerStores.id, payoutOrders.storeId))
    .where(
      and(
        gte(payoutOrders.createdAt, input.start),
        lt(payoutOrders.createdAt, input.end),
        gt(payoutOrders.tdsPaise, 0n),
        input.storeId ? eq(payoutOrders.storeId, input.storeId) : undefined,
      ),
    )
    .groupBy(payoutOrders.storeId, retailerStores.legalName, retailerStores.pan, payoutOrders.tdsRateBpSnap)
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
