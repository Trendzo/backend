import { eq } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { retailerAccounts } from '@/db/schema/index.js';

/**
 * Stores that belong to a guest account. A guest's workspace is a placeholder (drafts only),
 * never catalogue, so admin lists and searches keep these out.
 */
export const guestStoreIds = () =>
  db
    .select({ id: retailerAccounts.storeId })
    .from(retailerAccounts)
    .where(eq(retailerAccounts.status, 'guest'));
