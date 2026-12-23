/**
 * Referrals. A consumer redeems a friend's referral code once; that only LINKS the pair
 * (`pending`, nothing granted). Both sides are credited loyalty points (kind='bonus') when the
 * referee's first order is closed (kept, return window over), so a code is worth something only
 * to a real customer. One row per referee (the unique referee FK is the double-redeem guard).
 * `*_points` record the points actually granted (0 while pending, and 0 for a side that was
 * rewards-banned or capped).
 *
 * Rows from before the two-step flow are `rewarded` (they were granted instantly).
 */
import { relations } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { check, integer, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { consumers } from './identity.js';
import { orders } from './orders.js';

export const referrals = pgTable(
  'referrals',
  {
    id: text('id').primaryKey(),
    referrerConsumerId: text('referrer_consumer_id')
      .notNull()
      .references(() => consumers.id, { onDelete: 'cascade' }),
    refereeConsumerId: text('referee_consumer_id')
      .notNull()
      .references(() => consumers.id, { onDelete: 'cascade' }),
    referrerPoints: integer('referrer_points').notNull(),
    refereePoints: integer('referee_points').notNull(),
    /** pending → rewarded | rejected. */
    status: text('status').notNull().default('pending'),
    rewardedAt: timestamp('rewarded_at', { withTimezone: true, mode: 'date' }),
    /** The closed order that earned the reward. */
    rewardOrderId: text('reward_order_id').references(() => orders.id),
    rejectedReason: text('rejected_reason'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    // A consumer can be referred at most once.
    statusGuard: check('referrals_status', sql`${t.status} IN ('pending','rewarded','rejected')`),
    refereeUnique: uniqueIndex('referrals_referee_idx').on(t.refereeConsumerId),
    referrerIdx: uniqueIndex('referrals_referrer_referee_idx').on(
      t.referrerConsumerId,
      t.refereeConsumerId,
    ),
  }),
);

export const referralsRelations = relations(referrals, ({ one }) => ({
  referrer: one(consumers, {
    fields: [referrals.referrerConsumerId],
    references: [consumers.id],
  }),
  referee: one(consumers, {
    fields: [referrals.refereeConsumerId],
    references: [consumers.id],
  }),
}));
