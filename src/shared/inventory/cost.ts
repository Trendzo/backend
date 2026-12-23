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
