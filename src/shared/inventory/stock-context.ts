/**
 * Why stock is about to change. The database writes the ledger row itself (migration 0143), so a writer only
 * states the reason: call this in the SAME transaction, before the statement that changes `variants.stock`.
 */
import { and, desc, eq, ne, sql } from 'drizzle-orm';
import { inventoryAdjustments } from '@/db/schema/index.js';
import type { Executor } from '@/shared/db/executor.js';

export type StockContext = {
  reason: (typeof inventoryAdjustments.$inferInsert)['reason'];
  actorKind: string;
  actorId?: string | null | undefined;
  refKind?: string | null | undefined;
  refId?: string | null | undefined;
  note?: string | null | undefined;
};

export async function setStockContext(tx: Pick<Executor, 'execute'>, c: StockContext): Promise<void> {
  // Every setting is written each time, so nothing carries over from an earlier change in the transaction.
  await tx.execute(sql`SELECT
    set_config('closetx.stock_reason', ${c.reason}, true),
    set_config('closetx.stock_actor_kind', ${c.actorKind}, true),
    set_config('closetx.stock_actor_id', ${c.actorId ?? ''}, true),
    set_config('closetx.stock_ref_kind', ${c.refKind ?? ''}, true),
    set_config('closetx.stock_ref_id', ${c.refId ?? ''}, true),
    set_config('closetx.stock_note', ${c.note ?? ''}, true)`);
}

/** The ledger row the database just wrote for this variant. */
export async function lastStockEntry(tx: Pick<Executor, 'select'>, variantId: string) {
  const [row] = await tx
    .select()
    .from(inventoryAdjustments)
    .where(and(eq(inventoryAdjustments.variantId, variantId), eq(inventoryAdjustments.byDb, true)))
    .orderBy(desc(inventoryAdjustments.at))
    .limit(1);
  return row!;
}

/** What a history screen shows: the changes, not where each variant's ledger starts. */
export const visibleStockEntries = () =>
  and(ne(inventoryAdjustments.reason, 'opening_balance'), ne(inventoryAdjustments.delta, 0))!;
