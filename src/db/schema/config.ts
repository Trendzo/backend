import { relations, sql } from 'drizzle-orm';
import { check, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { adminAccounts } from './identity.js';

/**
 * Tunable platform constants. One row per knob; value is JSONB to accommodate scalars,
 * tables, and per-method maps (see PRODUCT_SPEC §"Seed Data" for the 26 default keys).
 *
 * Audit columns (`prior_value`, `last_changed_admin_id`, `last_changed_at`) let the admin
 * UI render an edit history without a separate audit table for this entity.
 */
export const platformConfig = pgTable('platform_config', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  description: text('description'),
  priorValue: jsonb('prior_value'),
  lastChangedAdminId: text('last_changed_admin_id').references(() => adminAccounts.id),
  lastChangedAt: timestamp('last_changed_at', { withTimezone: true, mode: 'date' })
    .notNull()
    .defaultNow(),
});

/**
 * TCS rate schedule (GST s.52: tax collected at source by the marketplace). The rate that applies is the
 * latest row whose `effective_from` has passed, read once when an order is placed and snapshotted on the
 * order, so a later change never rewrites an order that already exists. Changes are approved by a second
 * admin (money_approvals) and are append-only: history is the table.
 */
export const tcsRates = pgTable(
  'tcs_rates',
  {
    id: text('id').primaryKey(),
    rateBp: integer('rate_bp').notNull(),
    effectiveFrom: timestamp('effective_from', { withTimezone: true, mode: 'date' }).notNull(),
    createdByAdminId: text('created_by_admin_id').references(() => adminAccounts.id),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => ({
    effectiveFromUniq: uniqueIndex('tcs_rates_effective_from_uniq').on(t.effectiveFrom),
    rateRange: check('tcs_rates_rate_range', sql`${t.rateBp} >= 0 AND ${t.rateBp} <= 10000`),
  }),
);

// ===== Relations =====

export const platformConfigRelations = relations(platformConfig, ({ one }) => ({
  lastChangedBy: one(adminAccounts, {
    fields: [platformConfig.lastChangedAdminId],
    references: [adminAccounts.id],
  }),
}));
