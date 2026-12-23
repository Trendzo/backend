/**
 * Retailer authentication. One identity (phone OTP, optional password) for owner and staff;
 * what an account may DO is its tier (guest / unverified / verified), enforced centrally in
 * requireAuth, not here. App logins ask for a device session so the phone stays signed in.
 */
import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { retailerAccounts } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { signAccessToken, verifyAccessToken } from '@/shared/auth/jwt.js';
import { verifyPassword } from '@/shared/auth/password.js';
import { verifyOtpPhone } from '@/shared/otp/index.js';
import { isUniqueViolation } from '@/shared/db/errors.js';
import { guestConfig, mintGuest } from '@/shared/guest/mint.js';
import { findGuestAccount, upgradeGuestToRetailer } from '@/shared/guest/upgrade.js';
import { openInitialCycle } from '@/shared/kyc/cycles.js';
import {
  issueAppToken,
  refreshDeviceSession,
  revokeSession,
  startDeviceSession,
} from '@/shared/sessions/device-session.js';
import { SIGNUP_SETTINGS } from '@/shared/settings/definitions.js';
import { readSetting } from '@/shared/settings/registry.js';
import { createRetailerWorkspace } from '@/shared/store/workspace.js';
import { recordSignupConsent } from '@/shared/terms.js';
import type {
  DeviceCredentialBody,
  RetailerLoginBody,
  RetailerOtpLoginBody,
  RetailerSignupBody,
} from './retailer-auth.validators.js';

type Account = typeof retailerAccounts.$inferSelect;

const SIGNUP_TOKEN_TTL = '30m';

function shapeRetailer(a: Account) {
  return {
    id: a.id,
    email: a.email,
    legalName: a.legalName,
    phone: a.phone,
    status: a.status,
    storeId: a.storeId,
    subRole: a.subRole,
  };
}

/** The login response: a token, plus the device credential when the app asked for one. */
async function sessionFor(account: Account, opts: { device: boolean | undefined; ip: string | undefined }) {
  if (opts.device) {
    const s = await startDeviceSession({ accountId: account.id, subRole: account.subRole, ip: opts.ip });
    return ok({ token: s.token, retailer: shapeRetailer(account), deviceSession: { id: s.sessionId, secret: s.secret } });
  }
  return ok({ token: issueAppToken(account.id, account.subRole), retailer: shapeRetailer(account) });
}

function assertLoginAllowed(a: Account): void {
  if (a.suspendReason === 'account_deleted_by_user') {
    throw AppError.unauthorized('This account has been deleted');
  }
  // Terminated accounts may still sign in (read-only, enforced in requireAuth) so owners can
  // retrieve their records. A guest has no identity, so it can never log in.
  if (a.status === 'guest') throw new AppError(401, ErrorCode.InvalidCredentials, 'Email or password is incorrect');
}

export async function retailerLogin(input: { body: z.infer<typeof RetailerLoginBody>; ip?: string | undefined }) {
  const { email, password, deviceSession } = input.body;
  const retailer = await db.query.retailerAccounts.findFirst({ where: eq(retailerAccounts.email, email) });
  const passwordOk = retailer?.passwordHash ? await verifyPassword(password, retailer.passwordHash) : false;
  if (!retailer || !passwordOk) {
    throw new AppError(401, ErrorCode.InvalidCredentials, 'Email or password is incorrect');
  }
  assertLoginAllowed(retailer);
  return sessionFor(retailer, { device: deviceSession, ip: input.ip });
}

/**
 * Phone-OTP login. The client completes the OTP flow with its provider and posts the access
 * token; we re-verify it and match the canonical E.164 phone to an account. An UNKNOWN phone
 * is a new retailer: the answer carries a short-lived `signupToken` (the proof of that phone)
 * that the signup call needs, so nobody is asked for a second OTP.
 */
export async function retailerOtpLogin(input: { body: z.infer<typeof RetailerOtpLoginBody>; ip?: string | undefined }) {
  const phone = await verifyOtpPhone(input.body.accessToken, {
    audience: 'retailer',
    format: 'e164',
    provider: input.body.provider,
  });
  const retailer = await db.query.retailerAccounts.findFirst({ where: eq(retailerAccounts.phone, phone) });
  if (!retailer) {
    const signupOpen = await readSetting(SIGNUP_SETTINGS.signupEnabled);
    throw new AppError(
      401,
      ErrorCode.InvalidCredentials,
      'No retailer account is linked to this phone number',
      signupOpen ? { signupToken: signAccessToken({ sub: phone, kind: 'signup' }, { expiresIn: SIGNUP_TOKEN_TTL }) } : undefined,
    );
  }
  assertLoginAllowed(retailer);
  return sessionFor(retailer, { device: input.body.deviceSession, ip: input.ip });
}

/**
 * Phone signup: store name (+ optional location) -> an account and store, immediately usable.
 * A guest credential upgrades THAT guest's workspace in place; otherwise a fresh one is made.
 * The first account of a store is its owner.
 */
export async function retailerSignup(input: { body: z.infer<typeof RetailerSignupBody>; ip?: string | undefined; userAgent?: string | undefined }) {
  const { signupToken, storeName, location, guest } = input.body;
  let phone: string;
  try {
    const payload = verifyAccessToken(signupToken);
    if (payload.kind !== 'signup') throw new Error('wrong kind');
    phone = payload.sub;
  } catch {
    throw AppError.unauthorized('Please verify your phone number again');
  }
  if (!(await readSetting(SIGNUP_SETTINGS.signupEnabled))) {
    throw new AppError(403, ErrorCode.SignupDisabled, 'New signups are paused right now. Please try again later.');
  }

  try {
    const result = await db.transaction(async (tx) => {
      if (await tx.query.retailerAccounts.findFirst({ where: eq(retailerAccounts.phone, phone), columns: { id: true } })) {
        throw new AppError(409, ErrorCode.SignupIdentifierTaken, 'An account with this phone number already exists. Please log in.');
      }
      const existing = guest ? await findGuestAccount(tx, guest) : null;
      let accountId: string;
      let storeId: string;
      if (existing) {
        ({ accountId, storeId } = existing);
        await upgradeGuestToRetailer(tx, existing, { phone, storeName, location });
      } else {
        ({ accountId, storeId } = await createRetailerWorkspace(tx, { status: 'active', storeName, phone, location }));
      }
      await recordSignupConsent(tx, { storeId, accountId, userAgent: input.userAgent ?? 'app-signup' });
      // Verification starts as an empty draft, so the app has something to open straight away.
      await openInitialCycle(tx, storeId);
      const account = await tx.query.retailerAccounts.findFirst({ where: eq(retailerAccounts.id, accountId) });
      if (!account) throw new AppError(500, ErrorCode.InternalError, 'Account was not created');
      const deviceSession =
        existing && guest
          ? { id: guest.sessionId, secret: guest.secret, token: issueAppToken(accountId, account.subRole) }
          : await (async () => {
              const s = await startDeviceSession({ accountId, subRole: account.subRole, ip: input.ip }, tx);
              return { id: s.sessionId, secret: s.secret, token: s.token };
            })();
      return { account, deviceSession };
    });
    const { token, ...cred } = result.deviceSession;
    return ok({ token, retailer: shapeRetailer(result.account), deviceSession: cred });
  } catch (e) {
    // Two signups for one phone racing past the check above.
    if (isUniqueViolation(e)) {
      throw new AppError(409, ErrorCode.SignupIdentifierTaken, 'An account with this phone number already exists. Please log in.');
    }
    throw e;
  }
}

// --------------------------------------------------------------- device sessions

export const guestPublicConfig = async () => ok(await guestConfig());

export async function guestMint(input: { ip: string | undefined }) {
  const s = await mintGuest(input);
  return ok({ token: s.token, deviceSession: { id: s.sessionId, secret: s.secret } });
}

export async function sessionRefresh(input: { body: z.infer<typeof DeviceCredentialBody> }) {
  const { token } = await refreshDeviceSession(input.body);
  return ok({ token });
}

export async function sessionLogout(input: { body: z.infer<typeof DeviceCredentialBody> }) {
  await revokeSession(input.body);
  return ok({ revoked: true });
}
