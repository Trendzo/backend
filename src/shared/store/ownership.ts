/**
 * Single-owner rule for a store: exactly one account is the owner. The first account of a
 * store (its signup) is the owner; a partial unique index backs the rule in the database, and
 * the only way to change the owner is this function (admin "transfer ownership").
 */
import { and, eq } from 'drizzle-orm';
import type { db } from '@/db/client.js';
import { retailerAccounts } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Hand ownership to `newOwnerId` (an active account of the store); the previous owner becomes a manager. */
export async function transferOwnership(tx: Tx, storeId: string, newOwnerId: string) {
  const target = await tx.query.retailerAccounts.findFirst({
    where: and(eq(retailerAccounts.id, newOwnerId), eq(retailerAccounts.storeId, storeId)),
    columns: { id: true, status: true, subRole: true },
  });
  if (!target) throw new AppError(404, ErrorCode.NotFound, 'That account does not belong to this store');
  if (target.subRole === 'owner') throw new AppError(409, ErrorCode.InvalidState, 'That account is already the owner');
  if (target.status !== 'active') {
    throw new AppError(409, ErrorCode.InvalidState, `Only an active account can become the owner (this one is ${target.status})`);
  }
  // Demote first: the unique index allows one owner at a time.
  const demoted = await tx
    .update(retailerAccounts)
    .set({ subRole: 'manager' })
    .where(and(eq(retailerAccounts.storeId, storeId), eq(retailerAccounts.subRole, 'owner')))
    .returning({ id: retailerAccounts.id });
  await tx.update(retailerAccounts).set({ subRole: 'owner' }).where(eq(retailerAccounts.id, target.id));
  return { previousOwnerId: demoted[0]?.id ?? null, newOwnerId: target.id };
}
