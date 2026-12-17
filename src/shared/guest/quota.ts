/**
 * Guest usage counters. Atomic single-statement increments (no rate-limit plugin exists, and
 * a guest costs real model money), so concurrent requests can never overshoot a limit.
 *
 *   per guest, lifetime : scope `g:<guestId>`, day LIFETIME_DAY
 *   per IP, per day     : scope `ip:<hash>`,   day today (minting)
 *   platform, per day   : scope `global`,      day today (AI budget across all guests)
 */
import { sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { loadGuestConfig, type GuestConfig } from './config.js';
import type { GuestPrincipal } from './principal.js';

export const LIFETIME_DAY = '1970-01-01';

/** What a guest can spend. `upload` and `voice` have no platform-wide daily budget. */
export type GuestQuotaKind = 'mockup' | 'chat_turn' | 'voice' | 'upload';

const PER_GUEST_LIMIT: Record<GuestQuotaKind, keyof GuestConfig> = {
  mockup: 'maxMockupRuns',
  chat_turn: 'maxChatTurns',
  voice: 'maxVoiceNotes',
  upload: 'maxUploads',
};
const GLOBAL_BUDGET: Partial<Record<GuestQuotaKind, keyof GuestConfig>> = {
  mockup: 'dailyMockupBudget',
  chat_turn: 'dailyChatTurnBudget',
};

export const todayUtc = () => new Date().toISOString().slice(0, 10);

/** Add one to a counter unless it is already at `limit`. True when the slot was taken. */
export async function bump(scope: string, day: string, kind: string, limit: number): Promise<boolean> {
  if (limit <= 0) return false;
  const res = await db.execute(sql`
    INSERT INTO guest_quota_counters (scope, day, kind, count)
    VALUES (${scope}, ${day}::date, ${kind}, 1)
    ON CONFLICT (scope, day, kind)
    DO UPDATE SET count = guest_quota_counters.count + 1
      WHERE guest_quota_counters.count < ${limit}
    RETURNING count`);
  return res.rows.length > 0;
}

export async function unbump(scope: string, day: string, kind: string): Promise<void> {
  await db.execute(sql`
    UPDATE guest_quota_counters SET count = GREATEST(count - 1, 0)
    WHERE scope = ${scope} AND day = ${day}::date AND kind = ${kind}`);
}

export async function readCounter(scope: string, day: string, kind: string): Promise<number> {
  const res = await db.execute(sql`
    SELECT count FROM guest_quota_counters WHERE scope = ${scope} AND day = ${day}::date AND kind = ${kind}`);
  return Number((res.rows[0] as { count?: number } | undefined)?.count ?? 0);
}

/**
 * Spend one unit of `kind` for a guest. NO-OP for everyone else, so call sites don't branch.
 * Returns `release()` - call it when the work failed before producing a result so a failed
 * model call does not burn the guest's allowance.
 */
export async function consumeGuestQuota(
  guest: GuestPrincipal | undefined,
  kind: GuestQuotaKind,
): Promise<() => Promise<void>> {
  if (!guest) return async () => {};
  const cfg = await loadGuestConfig();
  const limit = cfg[PER_GUEST_LIMIT[kind]] as number;
  const scope = `g:${guest.sessionId}`;

  if (!(await bump(scope, LIFETIME_DAY, kind, limit))) {
    throw new AppError(429, ErrorCode.GuestAiLimitReached, 'You have used all your free AI runs. Create an account to continue.', {
      kind,
      limit,
    });
  }
  const budgetKey = GLOBAL_BUDGET[kind];
  if (budgetKey) {
    const today = todayUtc();
    if (!(await bump('global', today, kind, cfg[budgetKey] as number))) {
      await unbump(scope, LIFETIME_DAY, kind);
      throw new AppError(429, ErrorCode.GuestAiLimitReached, 'Free AI is very busy right now. Please try again later, or create an account.', {
        kind,
        limit: 0,
        reason: 'platform_budget',
      });
    }
    return async () => {
      await unbump(scope, LIFETIME_DAY, kind);
      await unbump('global', today, kind);
    };
  }
  return async () => unbump(scope, LIFETIME_DAY, kind);
}

/** Run `work` after taking a unit; refund the unit if `work` throws. */
export async function withGuestQuota<T>(
  guest: GuestPrincipal | undefined,
  kind: GuestQuotaKind,
  work: () => Promise<T>,
): Promise<T> {
  const release = await consumeGuestQuota(guest, kind);
  try {
    return await work();
  } catch (e) {
    await release();
    throw e;
  }
}
