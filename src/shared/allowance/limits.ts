import { sql } from 'drizzle-orm';
import type { db } from '@/db/client.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { TIER_LIMIT_SETTINGS } from '@/shared/settings/definitions.js';
import { readSettings } from '@/shared/settings/registry.js';
import type { AllowancePrincipal } from './principal.js';
import type { LimitedTier } from './tiers.js';

type Executor = Pick<typeof db, 'execute'>;

export const limitsFor = (tier: LimitedTier) => readSettings(TIER_LIMIT_SETTINGS[tier]);

const UPGRADE_HINT: Record<LimitedTier, string> = {
  guest: 'Create an account to add more.',
  unverified: 'Get your store verified to add more.',
};

/**
 * Refuse a new draft when the store already holds its tier's product cap. Locks the store row
 * first, so two concurrent creates serialise and cannot both take the last slot (call it inside
 * the transaction that inserts the listing). Deleting a draft frees a slot.
 */
export async function assertProductSlot(ex: Executor, who: AllowancePrincipal): Promise<void> {
  const { maxProducts } = await limitsFor(who.tier);
  await ex.execute(sql`SELECT id FROM retailer_stores WHERE id = ${who.storeId} FOR UPDATE`);
  const res = await ex.execute(sql`SELECT count(*)::int AS n FROM product_listings WHERE store_id = ${who.storeId}`);
  const used = Number((res.rows[0] as { n?: number } | undefined)?.n ?? 0);
  if (used >= maxProducts) {
    throw new AppError(
      403,
      ErrorCode.AllowanceLimitReached,
      `You have reached the limit of ${maxProducts} products. ${UPGRADE_HINT[who.tier]}`,
      { tier: who.tier, limit: maxProducts, used },
    );
  }
}

export const upgradeHint = (tier: LimitedTier) => UPGRADE_HINT[tier];
