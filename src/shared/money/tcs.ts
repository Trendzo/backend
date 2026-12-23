/**
 * TCS (tax collected at source by the marketplace): the ONE rounding rule and the ONE place the rate comes from.
 *
 * The base differs by document (checkout: the value of supply; payout: net of returns), but every one of them
 * is `computeTcs(base, rate)`, so the figures on the invoice memo, the payout and the TCS report cannot drift.
 */
import { desc, lte } from 'drizzle-orm';
import { tcsRates } from '@/db/schema/index.js';
import type { Executor } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';

/** floor(base x rate / 10000), exact for any amount; 0 for a non-positive base or rate. */
export function computeTcs(basePaise: number, rateBp: number): number {
  if (basePaise <= 0 || rateBp <= 0) return 0;
  return Number((BigInt(basePaise) * BigInt(rateBp)) / 10_000n);
}

export type TcsSchedule = Array<{ effectiveFrom: Date; rateBp: number }>;

/** The whole schedule, newest first: for a report that needs the rate at many dates. */
export async function loadTcsSchedule(exec: Executor): Promise<TcsSchedule> {
  return exec.select({ effectiveFrom: tcsRates.effectiveFrom, rateBp: tcsRates.rateBp }).from(tcsRates).orderBy(desc(tcsRates.effectiveFrom));
}

/** The rate in force at `at` within a loaded schedule (newest first). */
export function rateAt(schedule: TcsSchedule, at: Date): number {
  const row = schedule.find((r) => r.effectiveFrom.getTime() <= at.getTime());
  if (!row) throw new AppError(500, ErrorCode.InternalError, 'No TCS rate is in force: the schedule is empty');
  return row.rateBp;
}

/** The rate in force at `at` (default now): the latest schedule row that has started. */
export async function readTcsRateBp(exec: Executor, at: Date = new Date()): Promise<number> {
  const [row] = await exec
    .select({ rateBp: tcsRates.rateBp })
    .from(tcsRates)
    .where(lte(tcsRates.effectiveFrom, at))
    .orderBy(desc(tcsRates.effectiveFrom))
    .limit(1);
  if (!row) throw new AppError(500, ErrorCode.InternalError, 'No TCS rate is in force: the schedule is empty');
  return row.rateBp;
}
