/**
 * Retailer APP sessions. Access tokens are short (24h); the app holds a long-lived device
 * credential `{sessionId, secret}` and trades it for a new token whenever the old one expires,
 * so a retailer on a phone is never bounced to login by token expiry. The credential dies only
 * on an explicit event (logout, termination, staff deactivation, guest claim) or after
 * `device_session_idle_days` of not being used. Web logins use plain JWTs and have no session.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { retailerAccounts, retailerDeviceSessions } from '@/db/schema/index.js';
import { env } from '@/config/env.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { ACCOUNT_SETTINGS } from '@/shared/settings/definitions.js';
import { readSetting } from '@/shared/settings/registry.js';

const APP_TOKEN_TTL = '24h';
const PURGE_REVOKED_AFTER_DAYS = 30;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const hashIp = (ip: string | undefined) =>
  createHmac('sha256', env.JWT_ACCESS_SECRET).update(ip ?? 'unknown').digest('hex').slice(0, 32);

export function secretMatches(secret: string, hash: string): boolean {
  const a = Buffer.from(sha256(secret), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export const issueAppToken = (accountId: string, subRole: string) =>
  signAccessToken({ sub: accountId, kind: 'retailer', subRole }, { expiresIn: APP_TOKEN_TTL });

export type DeviceCredential = { sessionId: string; secret: string };
type Executor = Pick<typeof db, 'insert' | 'update'>;

/** Open a session for `accountId` and return the credential the app will keep plus a first token. */
export async function startDeviceSession(
  input: { accountId: string; subRole: string; ip?: string | undefined },
  ex: Executor = db,
): Promise<DeviceCredential & { token: string }> {
  const sessionId = newId(IdPrefix.DeviceSession);
  const secret = randomBytes(24).toString('base64url');
  await ex.insert(retailerDeviceSessions).values({
    id: sessionId,
    accountId: input.accountId,
    secretHash: sha256(secret),
    ipHash: hashIp(input.ip),
  });
  return { sessionId, secret, token: issueAppToken(input.accountId, input.subRole) };
}

/** Exchange the device credential for a fresh access token. */
export async function refreshDeviceSession(input: DeviceCredential) {
  const s = await db.query.retailerDeviceSessions.findFirst({
    where: eq(retailerDeviceSessions.id, input.sessionId),
  });
  if (!s || !secretMatches(input.secret, s.secretHash)) {
    throw new AppError(404, ErrorCode.SessionNotFound, 'This session no longer exists. Please log in.');
  }
  if (s.revokedAt) {
    throw new AppError(410, ErrorCode.SessionRevoked, 'This session has ended. Please log in.', {
      reason: s.revokedReason ?? 'logout',
    });
  }
  const account = s.accountId
    ? await db.query.retailerAccounts.findFirst({
        where: eq(retailerAccounts.id, s.accountId),
        columns: { id: true, subRole: true, suspendReason: true },
      })
    : undefined;
  if (!account) throw new AppError(404, ErrorCode.SessionNotFound, 'This session no longer exists. Please log in.');
  if (account.suspendReason === 'account_deleted_by_user') {
    throw new AppError(410, ErrorCode.SessionRevoked, 'This account has been deleted.', { reason: 'deleted' });
  }
  await db.update(retailerDeviceSessions).set({ lastSeenAt: new Date() }).where(eq(retailerDeviceSessions.id, s.id));
  return { accountId: account.id, token: issueAppToken(account.id, account.subRole) };
}

/** End every live session of an account (terminate / deactivate / claim). */
export async function revokeAccountSessions(
  ex: Pick<typeof db, 'update'>,
  accountId: string,
  reason: 'logout' | 'terminated' | 'staff_deactivated' | 'claimed' | 'closed',
): Promise<void> {
  await ex
    .update(retailerDeviceSessions)
    .set({ revokedAt: new Date(), revokedReason: reason })
    .where(and(eq(retailerDeviceSessions.accountId, accountId), isNull(retailerDeviceSessions.revokedAt)));
}

/** End one session (explicit logout from that phone). */
export async function revokeSession(input: DeviceCredential): Promise<void> {
  const s = await db.query.retailerDeviceSessions.findFirst({
    where: eq(retailerDeviceSessions.id, input.sessionId),
  });
  if (!s || !secretMatches(input.secret, s.secretHash) || s.revokedAt) return;
  await db
    .update(retailerDeviceSessions)
    .set({ revokedAt: new Date(), revokedReason: 'logout' })
    .where(eq(retailerDeviceSessions.id, s.id));
}

/** Forget phones not used for `device_session_idle_days`, and revoked rows once they have been seen. */
export async function sweepDeviceSessions(): Promise<{ idle: number; revoked: number }> {
  const idleDays = await readSetting(ACCOUNT_SETTINGS.sessionIdleDays);
  const idleCutoff = new Date(Date.now() - idleDays * 86_400_000);
  const revokedCutoff = new Date(Date.now() - PURGE_REVOKED_AFTER_DAYS * 86_400_000);
  const idle = await db
    .delete(retailerDeviceSessions)
    .where(and(isNull(retailerDeviceSessions.revokedAt), lt(retailerDeviceSessions.lastSeenAt, idleCutoff)))
    .returning({ id: retailerDeviceSessions.id });
  const revoked = await db
    .delete(retailerDeviceSessions)
    .where(and(sql`${retailerDeviceSessions.revokedAt} IS NOT NULL`, lt(retailerDeviceSessions.revokedAt, revokedCutoff)))
    .returning({ id: retailerDeviceSessions.id });
  return { idle: idle.length, revoked: revoked.length };
}
