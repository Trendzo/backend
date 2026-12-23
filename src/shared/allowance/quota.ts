/**
 * Usage counters for pre-verification stores. Atomic single-statement increments (no
 * rate-limit plugin exists, and an unverified store costs real model money), so concurrent
 * requests can never overshoot a limit.
 *
 *   per store, lifetime : scope `store:<id>`, day LIFETIME_DAY  (carries over guest -> unverified)
 *   per IP, per day     : scope `ip:<hash>`,  day today          (guest minting)
 *   platform, per day   : scope `global`,     day today          (AI budget across all stores)
 */
import { sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { SIGNUP_SETTINGS } from '@/shared/settings/definitions.js';
import { readSettings } from '@/shared/settings/registry.js';
import { limitsFor, upgradeHint } from './limits.js';
import type { AllowancePrincipal } from './principal.js';

export const LIFETIME_DAY = '1970-01-01';

/** What a store can spend. `upload` and `voice` have no platform-wide daily budget. */
export type AllowanceKind = 'mockup' | 'chat_turn' | 'voice' | 'upload';

const LIMIT_FIELD = {
  mockup: 'maxMockupRuns',
  chat_turn: 'maxChatTurns',
  voice: 'maxVoiceNotes',
  upload: 'maxUploads',
} as const;
const BUDGET_FIELD = { mockup: 'dailyMockupBudget', chat_turn: 'dailyChatTurnBudget' } as const;

export const todayUtc = () => new Date().toISOString().slice(0, 10);
export const storeScope = (storeId: string) => `store:${storeId}`;

/** Add one to a counter unless it is already at `limit`. True when the slot was taken. */
export async function bump(scope: string, day: string, kind: string, limit: number): Promise<boolean> {
  if (limit <= 0) return false;
  const res = await db.execute(sql`
    INSERT INTO allowance_counters (scope, day, kind, count)
    VALUES (${scope}, ${day}::date, ${kind}, 1)
    ON CONFLICT (scope, day, kind)
    DO UPDATE SET count = allowance_counters.count + 1
      WHERE allowance_counters.count < ${limit}
    RETURNING count`);
  return res.rows.length > 0;
}

export async function unbump(scope: string, day: string, kind: string): Promise<void> {
  await db.execute(sql`
    UPDATE allowance_counters SET count = GREATEST(count - 1, 0)
    WHERE scope = ${scope} AND day = ${day}::date AND kind = ${kind}`);
}

export async function readCounter(scope: string, day: string, kind: string): Promise<number> {
  const res = await db.execute(sql`
    SELECT count FROM allowance_counters WHERE scope = ${scope} AND day = ${day}::date AND kind = ${kind}`);
  return Number((res.rows[0] as { count?: number } | undefined)?.count ?? 0);
}

/**
 * Spend one unit of `kind`. NO-OP when `who` is undefined (a verified retailer), so call sites
 * don't branch. Returns `release()` - call it when the work failed before producing a result,
 * so a failed model call does not burn the allowance.
 */
export async function consumeAllowance(
  who: AllowancePrincipal | undefined,
  kind: AllowanceKind,
): Promise<() => Promise<void>> {
  if (!who) return async () => {};
  const limit = (await limitsFor(who.tier))[LIMIT_FIELD[kind]];
  const scope = storeScope(who.storeId);

  if (!(await bump(scope, LIFETIME_DAY, kind, limit))) {
    throw new AppError(429, ErrorCode.AllowanceAiLimitReached, `You have used all your free AI runs. ${upgradeHint(who.tier)}`, {
      tier: who.tier,
      kind,
      limit,
    });
  }
  const budgetField = kind === 'mockup' || kind === 'chat_turn' ? BUDGET_FIELD[kind] : undefined;
  if (budgetField) {
    const today = todayUtc();
    const budget = (await readSettings(SIGNUP_SETTINGS))[budgetField];
    if (!(await bump('global', today, kind, budget))) {
      await unbump(scope, LIFETIME_DAY, kind);
      throw new AppError(429, ErrorCode.AllowanceAiLimitReached, 'Free AI is very busy right now. Please try again later.', {
        tier: who.tier,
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
export async function withAllowance<T>(
  who: AllowancePrincipal | undefined,
  kind: AllowanceKind,
  work: () => Promise<T>,
): Promise<T> {
  const release = await consumeAllowance(who, kind);
  try {
    return await work();
  } catch (e) {
    await release();
    throw e;
  }
}
