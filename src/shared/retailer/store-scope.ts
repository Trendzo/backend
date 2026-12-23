/** The store a retailer account works for. Every store-scoped retailer query starts here. */
import { eq } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { retailerAccounts } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { isAllowed, type RetailerAction } from '@/shared/permissions.js';

export async function storeIdOf(retailerId: string): Promise<string> {
  const retailer = await db.query.retailerAccounts.findFirst({
    where: eq(retailerAccounts.id, retailerId),
    columns: { storeId: true },
  });
  if (!retailer?.storeId) throw new AppError(404, ErrorCode.NotFound, 'Store not found');
  return retailer.storeId;
}

/** Whether the account may do this now (the stored sub-role, not the one in the token). */
export async function accountCan(retailerId: string, action: RetailerAction): Promise<boolean> {
  const account = await db.query.retailerAccounts.findFirst({
    where: eq(retailerAccounts.id, retailerId),
    columns: { subRole: true },
  });
  return account?.subRole ? isAllowed('retailer', account.subRole, action) : false;
}
