import { sql } from 'drizzle-orm';
import type { db } from '@/db/client.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { loadGuestConfig } from './config.js';

type Executor = Pick<typeof db, 'execute'>;

/**
 * Refuse a new draft when the guest already holds `guest_max_products`. Locks the guest's
 * session row first, so two concurrent creates serialise and cannot both take the last slot
 * (call it inside the transaction that inserts the listing). Deleting a draft frees a slot.
 */
export async function assertGuestProductSlot(ex: Executor, storeId: string): Promise<void> {
  const cfg = await loadGuestConfig();
  await ex.execute(sql`SELECT id FROM guest_sessions WHERE store_id = ${storeId} FOR UPDATE`);
  const res = await ex.execute(sql`SELECT count(*)::int AS n FROM product_listings WHERE store_id = ${storeId}`);
  const used = Number((res.rows[0] as { n?: number } | undefined)?.n ?? 0);
  if (used >= cfg.maxProducts) {
    throw new AppError(
      403,
      ErrorCode.GuestLimitReached,
      `You can add up to ${cfg.maxProducts} products before creating an account.`,
      { limit: cfg.maxProducts, used },
    );
  }
}
