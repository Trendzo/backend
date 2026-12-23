import type { FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { retailerAccounts, retailerStores } from '@/db/schema/index.js';
import { tierOf, type LimitedTier, type Tier } from './tiers.js';

/** The retailer behind a request; set by requireAuth for every retailer-kind token. */
export type RetailerPrincipal = {
  accountId: string;
  storeId: string | null;
  tier: Tier;
  status: string;
  suspendReason: string | null;
};

/** A principal that is subject to allowances (guest or unverified) and owns a store. */
export type AllowancePrincipal = { accountId: string; storeId: string; tier: LimitedTier };

declare module 'fastify' {
  interface FastifyRequest {
    principal?: RetailerPrincipal;
  }
}

export async function resolvePrincipal(accountId: string): Promise<RetailerPrincipal | null> {
  const [row] = await db
    .select({
      status: retailerAccounts.status,
      suspendReason: retailerAccounts.suspendReason,
      storeId: retailerAccounts.storeId,
      verifiedAt: retailerStores.verifiedAt,
    })
    .from(retailerAccounts)
    .leftJoin(retailerStores, eq(retailerStores.id, retailerAccounts.storeId))
    .where(eq(retailerAccounts.id, accountId))
    .limit(1);
  if (!row) return null;
  return {
    accountId,
    storeId: row.storeId,
    tier: tierOf(row, row.storeId ? { verifiedAt: row.verifiedAt } : null),
    status: row.status,
    suspendReason: row.suspendReason,
  };
}

/** The allowance subject of a request: undefined for verified retailers, so call sites don't branch. */
export function allowanceOf(req: FastifyRequest): AllowancePrincipal | undefined {
  const p = req.principal;
  if (!p || p.tier === 'verified' || !p.storeId) return undefined;
  return { accountId: p.accountId, storeId: p.storeId, tier: p.tier };
}
