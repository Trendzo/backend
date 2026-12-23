/** Weighted-average cost: the one place that maintains `variant_costs`. */
import { sql } from 'drizzle-orm';
import { variantCosts } from '@/db/schema/index.js';
import type { Executor } from '@/shared/db/executor.js';

const divRound = (n: bigint, d: bigint) => Number((n + d / 2n) / d);

/** Average after receiving `qty` units costing `valuePaise` in total. No stock or no known cost: the new cost wins. */
export function costAfterReceipt(stock: number, costPaise: number | null, qty: number, valuePaise: number): number {
  if (stock <= 0 || costPaise === null) return divRound(BigInt(valuePaise), BigInt(qty));
  return divRound(BigInt(stock) * BigInt(costPaise) + BigInt(valuePaise), BigInt(stock + qty));
}

/** Average after sending `qty` units back at `valuePaise`. With nothing left, or less than nothing, it stays. */
export function costAfterReturn(stock: number, costPaise: number, qty: number, valuePaise: number): number {
  const left = stock - qty;
  const value = BigInt(stock) * BigInt(costPaise) - BigInt(valuePaise);
  return left <= 0 || value < 0n ? costPaise : divRound(value, BigInt(left));
}

export async function setCost(tx: Executor, variantId: string, costPaise: number): Promise<void> {
  await tx
    .insert(variantCosts)
    .values({ variantId, costPaise })
    .onConflictDoUpdate({ target: variantCosts.variantId, set: { costPaise, updatedAt: sql`now()` } });
}

/**
 * Record what the units of a new sale had cost, inside the sale's transaction. A product whose cost is not
 * known yet gets no row: unknown is not zero.
 */
export async function snapshotSaleCosts(tx: Executor, sale: { posSaleId: string } | { orderId: string }): Promise<void> {
  await tx.execute(
    'orderId' in sale
      ? sql`INSERT INTO order_item_costs (order_item_id, unit_cost_paise)
            SELECT i.id, c.cost_paise FROM order_items i JOIN variant_costs c ON c.variant_id = i.variant_id
             WHERE i.order_id = ${sale.orderId}`
      : sql`INSERT INTO pos_sale_item_costs (pos_sale_item_id, unit_cost_paise)
            SELECT i.id, c.cost_paise FROM pos_sale_items i JOIN variant_costs c ON c.variant_id = i.variant_id
             WHERE i.sale_id = ${sale.posSaleId}`,
  );
}
