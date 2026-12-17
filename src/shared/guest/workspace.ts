/**
 * Guest workspace lifecycle: mint, device-credential refresh, summary.
 * A guest is a placeholder retailer account + store (status 'guest') plus a guest_sessions
 * row holding sha256(secret). The app keeps {guestId, secret} and re-mints a short token
 * with it whenever the previous one expires, so no guest ever sees "session expired".
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import {
  guestSessions,
  productListings,
  retailerAccounts,
  retailerApplications,
  retailerStores,
} from '@/db/schema/index.js';
import { env } from '@/config/env.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { loadGuestConfig } from './config.js';
import { bump, LIFETIME_DAY, readCounter, todayUtc, type GuestQuotaKind } from './quota.js';

const GUEST_TOKEN_TTL = '24h';
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const hashIp = (ip: string) => createHmac('sha256', env.JWT_ACCESS_SECRET).update(ip).digest('hex').slice(0, 32);

const issueToken = (accountId: string) =>
  signAccessToken({ sub: accountId, kind: 'retailer', subRole: 'owner' }, { expiresIn: GUEST_TOKEN_TTL });

export function secretMatches(secret: string, hash: string): boolean {
  const a = Buffer.from(sha256(secret), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Start a guest workspace. Per-IP daily cap bounds minting (the device id is client-supplied). */
export async function mintGuest(input: { ip: string | undefined }) {
  const cfg = await loadGuestConfig();
  if (!cfg.enabled) {
    throw new AppError(403, ErrorCode.GuestModeDisabled, 'Guest mode is not available right now. Please create an account.');
  }
  const ipHash = hashIp(input.ip ?? 'unknown');
  if (!(await bump(`ip:${ipHash}`, todayUtc(), 'mint', cfg.mintsPerIpPerDay))) {
    throw new AppError(429, ErrorCode.RateLimited, 'Too many guest sessions started from this network today. Please create an account.');
  }

  const guestId = newId('gst');
  const secret = randomBytes(24).toString('base64url');
  const storeId = newId(IdPrefix.Store);
  const accountId = newId(IdPrefix.Retailer);

  await db.transaction(async (tx) => {
    await tx.insert(retailerStores).values({
      id: storeId,
      legalEntityId: accountId,
      legalName: 'Guest workspace',
      gstin: 'GUEST',
      address: 'Guest workspace',
      stateCode: '00',
      lat: 0,
      lng: 0,
      status: 'guest',
      platformFeeBp: 0,
    });
    await tx.insert(retailerAccounts).values({
      id: accountId,
      storeId,
      email: `guest+${guestId}@guest.invalid`,
      passwordHash: '!', // not a bcrypt hash: password login can never succeed
      legalName: 'Guest',
      phone: '',
      gstin: 'GUEST',
      subRole: 'owner',
      status: 'guest',
    });
    await tx.insert(guestSessions).values({
      id: guestId,
      accountId,
      storeId,
      secretHash: sha256(secret),
      ipHash,
    });
  });

  return { guestId, secret, token: issueToken(accountId) };
}

/** Exchange the device credential for a fresh token. Distinguishes claimed from gone. */
export async function refreshGuest(input: { guestId: string; secret: string }) {
  const s = await db.query.guestSessions.findFirst({ where: eq(guestSessions.id, input.guestId) });
  if (!s || !secretMatches(input.secret, s.secretHash)) {
    throw new AppError(404, ErrorCode.GuestNotFound, 'This guest session no longer exists');
  }
  if (s.claimedAt) {
    throw new AppError(410, ErrorCode.GuestClaimed, 'Your products have moved to your account. Please log in.', {
      via: s.claimedVia,
    });
  }
  if (!s.accountId) {
    throw new AppError(404, ErrorCode.GuestNotFound, 'This guest session no longer exists');
  }
  await db.update(guestSessions).set({ lastSeenAt: new Date() }).where(eq(guestSessions.id, s.id));
  return { token: issueToken(s.accountId) };
}

/** Verify a {guestId, secret} pair and return the live (unclaimed) session, else null. */
export async function verifyGuestCredential(guestId: string, secret: string) {
  const s = await db.query.guestSessions.findFirst({ where: eq(guestSessions.id, guestId) });
  if (!s || s.claimedAt || !secretMatches(secret, s.secretHash)) return null;
  return s;
}

const USAGE_KINDS: GuestQuotaKind[] = ['mockup', 'chat_turn', 'voice', 'upload'];

export async function guestSummary(sessionId: string) {
  const cfg = await loadGuestConfig();
  const s = await db.query.guestSessions.findFirst({ where: eq(guestSessions.id, sessionId) });
  if (!s) throw new AppError(404, ErrorCode.GuestNotFound, 'This guest session no longer exists');

  const limits: Record<GuestQuotaKind, number> = {
    mockup: cfg.maxMockupRuns,
    chat_turn: cfg.maxChatTurns,
    voice: cfg.maxVoiceNotes,
    upload: cfg.maxUploads,
  };
  const usage: Record<string, { used: number; limit: number }> = {};
  for (const k of USAGE_KINDS) {
    usage[k] = { used: await readCounter(`g:${sessionId}`, LIFETIME_DAY, k), limit: limits[k] };
  }

  const productCount = s.storeId ? await countGuestProducts(s.storeId) : 0;
  const app = s.applicationId
    ? await db.query.retailerApplications.findFirst({
        where: eq(retailerApplications.id, s.applicationId),
        columns: { id: true, status: true },
      })
    : null;

  return {
    productCount,
    maxProducts: cfg.maxProducts,
    usage,
    application: app ? { id: app.id, status: app.status } : null,
  };
}

export async function countGuestProducts(storeId: string): Promise<number> {
  const res = await db.execute(
    sql`SELECT count(*)::int AS n FROM ${productListings} WHERE ${productListings.storeId} = ${storeId}`,
  );
  return Number((res.rows[0] as { n?: number } | undefined)?.n ?? 0);
}
