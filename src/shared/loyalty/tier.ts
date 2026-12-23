/**
 * The loyalty tier: ONE definition, read by the admin consumer view, the consumer's own loyalty screen and the
 * tier cohorts of a targeted drop.
 *
 * Tier follows lifetime points EARNED, not the balance (spending points must not demote anyone). Earned =
 * order earn + bonuses (referral, spin, welcome, quiz, daily), less the earn clawed back by refunds. A refund
 * credit gives back points the customer had spent, and an admin adjustment is a correction, so neither is
 * earning. The sum runs over the whole history (bigint), never a page of recent rows.
 */
import { and, eq, inArray, like, or, sql } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { loyaltyTransactions } from '@/db/schema/index.js';
import { readConfigNumber } from '@/shared/config/read.js';

export type LoyaltyTier = 'bronze' | 'silver' | 'gold' | 'platinum';
export type TierThresholds = { silver: number; gold: number; platinum: number };

type Reader = Pick<typeof Db, 'select'>;

/** A refund's claw-back of the points a returned item earned. */
const CLAWBACK_KEY = 'refund:%:points_clawback';

const earnedExpr = sql<number>`greatest(coalesce(sum(${loyaltyTransactions.points}), 0), 0)::bigint`.mapWith(Number);
const countsAsEarning = or(
  inArray(loyaltyTransactions.kind, ['earn', 'bonus']),
  and(eq(loyaltyTransactions.kind, 'adjustment'), like(loyaltyTransactions.idempotencyKey, CLAWBACK_KEY)),
);

export async function loadTierThresholds(exec: Reader): Promise<TierThresholds> {
  return {
    silver: await readConfigNumber(exec, 'loyalty_tier_silver_min', 500),
    gold: await readConfigNumber(exec, 'loyalty_tier_gold_min', 2000),
    platinum: await readConfigNumber(exec, 'loyalty_tier_platinum_min', 5000),
  };
}

export function tierFor(lifetimeEarned: number, t: TierThresholds): LoyaltyTier {
  if (lifetimeEarned >= t.platinum) return 'platinum';
  if (lifetimeEarned >= t.gold) return 'gold';
  if (lifetimeEarned >= t.silver) return 'silver';
  return 'bronze';
}

export async function lifetimeEarnedPoints(exec: Reader, consumerId: string): Promise<number> {
  const [row] = await exec
    .select({ n: earnedExpr })
    .from(loyaltyTransactions)
    .where(and(eq(loyaltyTransactions.consumerId, consumerId), countsAsEarning));
  return row?.n ?? 0;
}

export async function loyaltyStanding(exec: Reader, consumerId: string) {
  const [lifetimeEarned, thresholds] = await Promise.all([
    lifetimeEarnedPoints(exec, consumerId),
    loadTierThresholds(exec),
  ]);
  const tier = tierFor(lifetimeEarned, thresholds);
  const next = tier === 'bronze' ? 'silver' : tier === 'silver' ? 'gold' : tier === 'gold' ? 'platinum' : null;
  return {
    tier,
    lifetimeEarnedPoints: lifetimeEarned,
    nextTier: next,
    pointsToNextTier: next ? Math.max(thresholds[next] - lifetimeEarned, 0) : 0,
  };
}

/** Everyone in a tier, for a targeted drop. Consumers who never earned a point are bronze. */
export async function consumerIdsInTier(exec: Reader & Pick<typeof Db, 'query'>, tier: LoyaltyTier): Promise<string[]> {
  const t = await loadTierThresholds(exec);
  const rows = await exec
    .select({ consumerId: loyaltyTransactions.consumerId, n: earnedExpr })
    .from(loyaltyTransactions)
    .where(countsAsEarning)
    .groupBy(loyaltyTransactions.consumerId);
  const inTier = rows.filter((r) => tierFor(r.n, t) === tier).map((r) => r.consumerId);
  if (tier !== 'bronze') return inTier;
  // Bronze also covers consumers with no earning row at all.
  const earners = new Set(rows.map((r) => r.consumerId));
  const everyone = await exec.query.consumers.findMany({ columns: { id: true } });
  return [...inTier, ...everyone.map((c) => c.id).filter((id) => !earners.has(id))];
}
