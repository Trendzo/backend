import type { FastifyRequest } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { guestSessions } from '@/db/schema/index.js';
import { AppError } from '@/shared/errors/app-error.js';

/** The guest behind a request; set by requireAuth when the retailer account has status 'guest'. */
export type GuestPrincipal = { sessionId: string; accountId: string; storeId: string };

declare module 'fastify' {
  interface FastifyRequest {
    guest?: GuestPrincipal;
  }
}

export const getGuest = (req: FastifyRequest): GuestPrincipal | undefined => req.guest;

const TOUCH_EVERY_MS = 5 * 60_000;

/** Load the session behind a guest account and keep `last_seen_at` fresh (throttled). */
export async function resolveGuestPrincipal(accountId: string): Promise<GuestPrincipal> {
  const s = await db.query.guestSessions.findFirst({ where: eq(guestSessions.accountId, accountId) });
  if (!s || !s.storeId || s.claimedAt) throw AppError.unauthorized('Account not found');
  if (Date.now() - s.lastSeenAt.getTime() > TOUCH_EVERY_MS) {
    await db.execute(sql`UPDATE guest_sessions SET last_seen_at = now() WHERE id = ${s.id}`);
  }
  return { sessionId: s.id, accountId, storeId: s.storeId };
}
