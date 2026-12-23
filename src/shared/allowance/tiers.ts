/**
 * The three things a retailer account can be, derived from data (never stored twice):
 *   guest       account.status = 'guest'                device credential only, no identity
 *   unverified  signed up, store.verified_at is null   own limits; cannot go live or sell
 *   verified    store.verified_at is set                everything
 */
export type Tier = 'guest' | 'unverified' | 'verified';

export const TIER_RANK: Record<Tier, number> = { guest: 0, unverified: 1, verified: 2 };

export const atLeast = (tier: Tier, min: Tier): boolean => TIER_RANK[tier] >= TIER_RANK[min];

export function tierOf(account: { status: string }, store: { verifiedAt: Date | null } | null | undefined): Tier {
  if (account.status === 'guest') return 'guest';
  return store?.verifiedAt ? 'verified' : 'unverified';
}

/** A tier that is subject to allowances. */
export type LimitedTier = Exclude<Tier, 'verified'>;
