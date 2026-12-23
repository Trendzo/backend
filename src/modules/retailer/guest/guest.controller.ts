import { eq } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { retailerAccounts, retailerStores } from '@/db/schema/index.js';
import type { AccessTokenPayload as Auth } from '@/shared/auth/jwt.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { claimGuestWorkspace } from '@/shared/guest/claim.js';
import type { DeviceCredentialBody } from '@/modules/auth/retailer-auth.validators.js';
import type { z } from 'zod';

/**
 * Login trigger: a signed-in retailer presents the guest device credential (kept from before
 * they logged in) and takes the guest's drafts over. A wrong secret looks exactly like
 * "no such guest": the id alone proves nothing.
 */
export async function claimOnLogin(input: { auth: Auth; isGuest: boolean; body: z.infer<typeof DeviceCredentialBody> }) {
  if (input.isGuest) throw AppError.forbidden('A guest cannot claim a guest workspace');

  const account = await db.query.retailerAccounts.findFirst({ where: eq(retailerAccounts.id, input.auth.sub) });
  const store = account?.storeId
    ? await db.query.retailerStores.findFirst({ where: eq(retailerStores.id, account.storeId) })
    : null;
  if (!account || !store || account.status !== 'active' || !['onboarding', 'active', 'paused'].includes(store.status)) {
    throw new AppError(409, ErrorCode.GuestClaimBlocked, 'This account cannot receive products right now.');
  }

  const result = await db.transaction((tx) =>
    claimGuestWorkspace(tx, {
      guest: input.body,
      target: { accountId: account.id, storeId: store.id },
    }),
  );
  if (result.status === 'missing') {
    throw new AppError(404, ErrorCode.SessionNotFound, 'This guest session no longer exists');
  }
  return ok({ moved: result.moved });
}
