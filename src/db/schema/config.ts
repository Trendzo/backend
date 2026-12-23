import { relations, sql } from 'drizzle-orm';
import { bigint, check, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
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

/**
 * TDS under section 194-O, effective-dated like `tcs_rates`. One row carries the whole rule, so a rate, its
 * threshold and its base can never come from different dates. No row in force means TDS is switched off.
 */
export const tdsRates = pgTable(
  'tds_rates',
  {
    id: text('id').primaryKey(),
    rateBp: integer('rate_bp').notNull(),
    noPanRateBp: integer('no_pan_rate_bp').notNull(),
    /** An individual or HUF seller with a PAN is exempt until its sales in the financial year pass this. */
    thresholdPaise: bigint('threshold_paise', { mode: 'number' }).notNull(),
    base: text('base', { enum: ['taxable', 'gross'] }).notNull(),
    effectiveFrom: timestamp('effective_from', { withTimezone: true, mode: 'date' }).notNull(),
    createdByAdminId: text('created_by_admin_id').references(() => adminAccounts.id),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => ({
    effectiveFromUniq: uniqueIndex('tds_rates_effective_from_uniq').on(t.effectiveFrom),
    rateRange: check('tds_rates_rate_range', sql`${t.rateBp} BETWEEN 0 AND 10000 AND ${t.noPanRateBp} BETWEEN 0 AND 10000`),
    thresholdGuard: check('tds_rates_threshold_non_negative', sql`${t.thresholdPaise} >= 0`),
    baseGuard: check('tds_rates_base', sql`${t.base} IN ('taxable', 'gross')`),
  }),
);

// ===== Relations =====

export const platformConfigRelations = relations(platformConfig, ({ one }) => ({
  lastChangedBy: one(adminAccounts, {
    fields: [platformConfig.lastChangedAdminId],
    references: [adminAccounts.id],
  }),
}));
