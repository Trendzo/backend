/** The HSN and unit a sold item's listing declares today, keyed by order-item or counter-sale-item id. */
import { eq, inArray } from 'drizzle-orm';
import { orderItems, posSaleItems, productListings, variants } from '@/db/schema/index.js';
import type { Executor } from '@/shared/db/executor.js';

type ItemRef = { orderItemId?: string | null; posSaleItemId?: string | null };
export type ListingTax = { hsn: string | null; uqc: string | null };

export async function listingTaxByItem(exec: Executor, refs: ItemRef[]): Promise<(ref: ItemRef) => ListingTax | undefined> {
  const found = new Map<string, ListingTax>();
  for (const [items, ids] of [
    [orderItems, refs.flatMap((r) => (r.orderItemId ? [r.orderItemId] : []))],
    [posSaleItems, refs.flatMap((r) => (r.posSaleItemId ? [r.posSaleItemId] : []))],
  ] as const) {
    if (ids.length === 0) continue;
    const rows = await exec
      .select({ id: items.id, hsn: productListings.hsn, uqc: productListings.uqc })
      .from(items)
      .innerJoin(variants, eq(variants.id, items.variantId))
      .innerJoin(productListings, eq(productListings.id, variants.listingId))
      .where(inArray(items.id, ids));
    for (const r of rows) found.set(r.id, { hsn: r.hsn, uqc: r.uqc });
  }
  return (ref) => found.get(ref.orderItemId ?? ref.posSaleItemId ?? '');
}
