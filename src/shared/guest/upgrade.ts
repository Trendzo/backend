/**
 * Signup by a guest: the guest's own account and store become the real ones. Nothing moves,
 * so drafts, chat history and used allowance carry over untouched, and the app keeps its
 * device session.
 */
import { and, eq } from 'drizzle-orm';
import type { db } from '@/db/client.js';
import { retailerAccounts, retailerDeviceSessions, retailerStores } from '@/db/schema/index.js';
import { secretMatches } from '@/shared/sessions/device-session.js';
import type { StoreLocation } from '@/shared/store/workspace.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The live guest account behind a device credential, or null (wrong secret, revoked, not a guest). */
export async function findGuestAccount(tx: Tx, cred: { sessionId: string; secret: string }) {
  const [row] = await tx
    .select({
      sessionId: retailerDeviceSessions.id,
      secretHash: retailerDeviceSessions.secretHash,
      accountId: retailerAccounts.id,
      storeId: retailerAccounts.storeId,
    })
    .from(retailerDeviceSessions)
    .innerJoin(retailerAccounts, eq(retailerAccounts.id, retailerDeviceSessions.accountId))
    .where(
      and(
        eq(retailerDeviceSessions.id, cred.sessionId),
        eq(retailerAccounts.status, 'guest'),
      ),
    )
    .limit(1);
  if (!row || !row.storeId || !secretMatches(cred.secret, row.secretHash)) return null;
  const session = await tx.query.retailerDeviceSessions.findFirst({
    where: eq(retailerDeviceSessions.id, row.sessionId),
    columns: { revokedAt: true },
  });
  if (session?.revokedAt) return null;
  return { sessionId: row.sessionId, accountId: row.accountId, storeId: row.storeId };
}

export async function upgradeGuestToRetailer(
  tx: Tx,
  guest: { accountId: string; storeId: string },
  input: { phone: string; storeName: string; location?: StoreLocation | null | undefined },
) {
  const loc = input.location ?? null;
  await tx
    .update(retailerAccounts)
    .set({ status: 'active', phone: input.phone })
    .where(eq(retailerAccounts.id, guest.accountId));
  await tx
    .update(retailerStores)
    .set({
      legalName: input.storeName,
      ...(loc
        ? { address: loc.address, pincode: loc.pincode ?? null, stateCode: loc.stateCode ?? null, lat: loc.lat, lng: loc.lng }
        : {}),
    })
    .where(eq(retailerStores.id, guest.storeId));
}
