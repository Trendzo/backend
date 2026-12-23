import { and, count, eq, isNull, ne } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { retailerAccounts, retailerStaffInvites } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ACCOUNT_SETTINGS } from '@/shared/settings/definitions.js';
import { readSettings } from '@/shared/settings/registry.js';

/**
 * May this store add one more team member? Enforces the admin's "unverified stores can add
 * staff" switch and the per-store cap (live accounts + open invites; 0 = unlimited).
 */
export async function assertCanAddStaff(store: { id: string; verifiedAt: Date | null }): Promise<void> {
  const cfg = await readSettings(ACCOUNT_SETTINGS);
  if (!store.verifiedAt && !cfg.unverifiedCanManageStaff) {
    throw new AppError(403, ErrorCode.VerificationRequired, 'Get your store verified to add team members.');
  }
  if (cfg.maxStaffPerStore <= 0) return;
  const [accounts, invites] = await Promise.all([
    db
      .select({ n: count() })
      .from(retailerAccounts)
      .where(and(eq(retailerAccounts.storeId, store.id), ne(retailerAccounts.status, 'terminated'))),
    db
      .select({ n: count() })
      .from(retailerStaffInvites)
      .where(
        and(
          eq(retailerStaffInvites.storeId, store.id),
          isNull(retailerStaffInvites.acceptedAt),
          isNull(retailerStaffInvites.revokedAt),
        ),
      ),
  ]);
  if (Number(accounts[0]?.n ?? 0) + Number(invites[0]?.n ?? 0) >= cfg.maxStaffPerStore) {
    throw new AppError(409, ErrorCode.InvalidState, `This store has reached its limit of ${cfg.maxStaffPerStore} team members.`);
  }
}
