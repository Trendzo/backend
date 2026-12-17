import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db/client.js';
import { guestSessions, retailerAccounts, retailerStores } from '@/db/schema/index.js';
import type { AccessTokenPayload as Auth } from '@/shared/auth/jwt.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { claimGuestWorkspace } from '@/shared/guest/claim.js';
import { loadGuestConfig } from '@/shared/guest/config.js';
import type { GuestPrincipal } from '@/shared/guest/principal.js';
import { guestSummary, mintGuest, refreshGuest, secretMatches } from '@/shared/guest/workspace.js';

export const GuestCredentialBody = z.object({
  guestId: z.string().min(8).max(64),
  secret: z.string().min(16).max(128),
});

/** Public: lets the app decide whether to show the "explore first" entry point. */
export async function publicConfig() {
  const cfg = await loadGuestConfig();
  return ok({ enabled: cfg.enabled, maxProducts: cfg.maxProducts });
}

export async function mint(input: { ip: string | undefined }) {
  const { guestId, secret, token } = await mintGuest({ ip: input.ip });
  return ok({ guestId, secret, token, summary: await guestSummary(guestId) });
}

export async function refresh(input: { body: z.infer<typeof GuestCredentialBody> }) {
  return ok(await refreshGuest(input.body));
}

export async function summary(input: { guest: GuestPrincipal }) {
  return ok(await guestSummary(input.guest.sessionId));
}

const gone = () => new AppError(404, ErrorCode.GuestNotFound, 'This guest session no longer exists');

/** Login trigger: a REAL retailer presents the guest credential and takes the drafts over. */
export async function claimOnLogin(input: {
  auth: Auth;
  guest?: GuestPrincipal | undefined;
  body: z.infer<typeof GuestCredentialBody>;
}) {
  if (input.guest) throw AppError.forbidden('A guest cannot claim a guest workspace');

  // The id is not a secret, the pair is: a wrong secret looks exactly like "no such guest".
  const s = await db.query.guestSessions.findFirst({ where: eq(guestSessions.id, input.body.guestId) });
  if (!s || !secretMatches(input.body.secret, s.secretHash)) throw gone();
  if (s.claimedAt) {
    throw new AppError(410, ErrorCode.GuestClaimed, 'These products were already moved to an account.', {
      via: s.claimedVia,
    });
  }

  const account = await db.query.retailerAccounts.findFirst({ where: eq(retailerAccounts.id, input.auth.sub) });
  const store = account?.storeId
    ? await db.query.retailerStores.findFirst({ where: eq(retailerStores.id, account.storeId) })
    : null;
  const usable =
    account?.status === 'active' && !!store && ['onboarding', 'active', 'paused'].includes(store.status);
  if (!account || !store || !usable) {
    throw new AppError(409, ErrorCode.GuestClaimBlocked, 'This account cannot receive products right now.');
  }

  const result = await db.transaction((tx) =>
    claimGuestWorkspace(tx, {
      guestSessionId: s.id,
      target: { accountId: account.id, storeId: store.id },
      via: 'login',
    }),
  );
  if (result.status === 'missing') throw gone();
  return ok({ moved: result.moved });
}
