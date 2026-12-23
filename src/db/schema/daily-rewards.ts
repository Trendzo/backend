/**
 * Daily reward claims: one row per consumer per Indian calendar day. The streak is a run of consecutive dates,
 * so it is read from these rows (no counter to drift); `streak_count` is the running length when the claim was
 * made, and the reward is the table entry for `(streak_count - 1) % 7`. The points granted are stored, so a
 * later change to the table never rewrites what a customer was given.
 */
import { sql } from 'drizzle-orm';
import { check, date, integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';
import { consumers } from './identity.js';

export const dailyRewardClaims = pgTable(
  'daily_reward_claims',
  {
    consumerId: text('consumer_id')
      .notNull()
      .references(() => consumers.id),
    claimDate: date('claim_date', { mode: 'string' }).notNull(),
    streakCount: integer('streak_count').notNull(),
    points: integer('points').notNull(),
    claimedAt: timestamp('claimed_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.consumerId, t.claimDate], name: 'daily_reward_claims_pk' }),
    shape: check('daily_reward_claims_shape', sql`${t.streakCount} >= 1 AND ${t.points} >= 0`),
  }),
);
