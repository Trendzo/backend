/**
 * Engagement rewards: the welcome bonus, the first style-quiz, and the daily streak. Each is a loyalty `bonus`
 * through the one ledger writer, keyed so that it can be paid once however many times it is asked for:
 *   welcome:<consumer>          once, at signup
 *   quiz:<consumer>             once
 *   daily:<consumer>:<date>     once per Indian calendar day
 * The amounts are the admin's knobs in platform_config (welcome_points, quiz_completion_points,
 * daily_reward_table); a knob set to 0 pays nothing and records nothing.
 */
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { dailyRewardClaims } from '@/db/schema/index.js';
import { AppError } from '@/shared/errors/app-error.js';
import { readConfigNumber, readConfigNumbers } from '@/shared/config/read.js';
import type { Tx } from '@/shared/db/executor.js';
import { SYSTEM_ACTOR } from '@/shared/ledger/actor.js';
import { applyLoyaltyDelta } from '@/shared/loyalty/apply-delta.js';
import { isRewardsBanned } from '@/shared/loyalty/grant.js';
import { istDate } from '@/shared/time/ist.js';

export const DEFAULT_DAILY_REWARD_TABLE = [10, 20, 30, 40, 50, 60, 100] as const;

/** `YYYY-MM-DD` minus one calendar day (pure date arithmetic, no time zone involved). */
function previousDate(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

async function grant(tx: Tx, consumerId: string, points: number, key: string, note: string) {
  if (points <= 0) return { granted: 0, replayed: false };
  const r = await applyLoyaltyDelta(tx, { consumerId, points, kind: 'bonus', actor: SYSTEM_ACTOR, idempotencyKey: key, note });
  return { granted: points, replayed: r.replayed };
}

/** The signup bonus. Inside the signup transaction, so the account and its bonus commit together. */
export async function grantWelcomePoints(tx: Tx, consumerId: string): Promise<number> {
  const points = await readConfigNumber(tx, 'welcome_points', 100);
  return (await grant(tx, consumerId, points, `welcome:${consumerId}`, 'Welcome bonus')).granted;
}

async function assertNotBanned(consumerId: string) {
  if (await isRewardsBanned(consumerId)) throw AppError.forbidden('Rewards are disabled on this account');
}

/** The first style-quiz completion. Later calls say so and pay nothing. */
export async function claimQuizPoints(consumerId: string) {
  await assertNotBanned(consumerId);
  return db.transaction(async (tx) => {
    const points = await readConfigNumber(tx, 'quiz_completion_points', 50);
    const r = await grant(tx, consumerId, points, `quiz:${consumerId}`, 'Style quiz completed');
    return { pointsGranted: r.replayed ? 0 : r.granted, alreadyClaimed: r.replayed };
  });
}

/** Where the customer stands today, without claiming anything. */
export async function dailyRewardState(consumerId: string, now = new Date()) {
  const today = istDate(now);
  const table = await readConfigNumbers(db, 'daily_reward_table', DEFAULT_DAILY_REWARD_TABLE);
  const [todayRow, yesterdayRow] = await Promise.all([
    db.query.dailyRewardClaims.findFirst({
      where: and(eq(dailyRewardClaims.consumerId, consumerId), eq(dailyRewardClaims.claimDate, today)),
    }),
    db.query.dailyRewardClaims.findFirst({
      where: and(eq(dailyRewardClaims.consumerId, consumerId), eq(dailyRewardClaims.claimDate, previousDate(today))),
    }),
  ]);
  // A streak that skipped yesterday is broken: the next claim is day 1.
  const streak = todayRow?.streakCount ?? yesterdayRow?.streakCount ?? 0;
  // After today's claim the next one is tomorrow's; before it, today's. Either way it extends `streak` by one.
  const index = streak % table.length;
  return {
    today,
    claimedToday: Boolean(todayRow),
    streak,
    table,
    nextDay: index + 1,
    nextPoints: table[index]!,
  };
}

/** Claim today's reward. Once per Indian calendar day; a second tap returns what was already given. */
export async function claimDailyReward(consumerId: string, now = new Date()) {
  await assertNotBanned(consumerId);
  const today = istDate(now);
  return db.transaction(async (tx) => {
    // One consumer's claims queue behind each other, so two taps cannot both create today's row.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'daily:' + consumerId}))`);
    const existing = await tx.query.dailyRewardClaims.findFirst({
      where: and(eq(dailyRewardClaims.consumerId, consumerId), eq(dailyRewardClaims.claimDate, today)),
    });
    if (existing) {
      return { claimedNow: false, streak: existing.streakCount, pointsGranted: 0, points: existing.points };
    }
    const yesterday = await tx.query.dailyRewardClaims.findFirst({
      where: and(eq(dailyRewardClaims.consumerId, consumerId), eq(dailyRewardClaims.claimDate, previousDate(today))),
    });
    const table = await readConfigNumbers(tx, 'daily_reward_table', DEFAULT_DAILY_REWARD_TABLE);
    const streak = (yesterday?.streakCount ?? 0) + 1;
    const points = table[(streak - 1) % table.length]!;
    await tx.insert(dailyRewardClaims).values({ consumerId, claimDate: today, streakCount: streak, points });
    await grant(tx, consumerId, points, `daily:${consumerId}:${today}`, `Daily reward, day ${streak}`);
    return { claimedNow: true, streak, pointsGranted: points, points };
  });
}
