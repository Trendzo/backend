/**
 * The counter's customer: a profile kept per phone (so a repeat customer is found, not duplicated) and the details
 * each sale was told, frozen on the sale. A sale needs no customer at all.
 */
import { and, eq } from 'drizzle-orm';
import { posCustomers } from '@/db/schema/index.js';
import type { Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';

/** What the request says about the buyer: already normalised and validated by the request schema. */
export type PosCustomerInput = {
  id?: string | undefined;
  name?: string | null | undefined;
  phone?: string | null | undefined;
  gstin?: string | null | undefined;
  address?: string | null | undefined;
};

/** The buyer as this sale records them. */
export type CustomerSnap = { name: string | null; phone: string | null; gstin: string | null; address: string | null };

const NOBODY: CustomerSnap = { name: null, phone: null, gstin: null, address: null };

/**
 * Find or create the buyer's profile and return it with the snapshot of the sale. A given `id` must be one of THIS
 * store's customers; otherwise a phone finds (or creates) the profile; a buyer with neither is snapshot only.
 * What the request says wins over the profile, and refreshes it.
 */
export async function resolveCustomer(
  tx: Tx,
  storeId: string,
  input?: PosCustomerInput,
): Promise<{ customerId: string | null; snap: CustomerSnap }> {
  if (!input) return { customerId: null, snap: NOBODY };

  let profile: typeof posCustomers.$inferSelect | undefined;
  if (input.id) {
    profile = await tx.query.posCustomers.findFirst({
      where: and(eq(posCustomers.id, input.id), eq(posCustomers.storeId, storeId)),
    });
    if (!profile) throw new AppError(404, ErrorCode.NotFound, 'Customer not found');
  } else if (input.phone) {
    profile = await tx.query.posCustomers.findFirst({
      where: and(eq(posCustomers.storeId, storeId), eq(posCustomers.phone, input.phone)),
    });
  }

  const merged: CustomerSnap = {
    name: input.name ?? profile?.name ?? null,
    phone: input.phone ?? profile?.phone ?? null,
    gstin: input.gstin ?? profile?.gstin ?? null,
    address: input.address ?? profile?.address ?? null,
  };

  if (profile) {
    const changed =
      merged.name !== profile.name || merged.gstin !== profile.gstin || merged.address !== profile.address ||
      merged.phone !== profile.phone;
    if (changed) await tx.update(posCustomers).set(merged).where(eq(posCustomers.id, profile.id));
    return { customerId: profile.id, snap: merged };
  }
  if (!merged.phone) return { customerId: null, snap: merged };

  // A phone seen for the first time. Two tills ringing the same new customer meet on the unique index: the loser
  // finds the winner's row.
  const id = newId(IdPrefix.PosCustomer);
  const [created] = await tx
    .insert(posCustomers)
    .values({ id, storeId, ...merged })
    .onConflictDoNothing()
    .returning({ id: posCustomers.id });
  if (created) return { customerId: created.id, snap: merged };
  const winner = await tx.query.posCustomers.findFirst({
    where: and(eq(posCustomers.storeId, storeId), eq(posCustomers.phone, merged.phone)),
  });
  return { customerId: winner?.id ?? null, snap: merged };
}
