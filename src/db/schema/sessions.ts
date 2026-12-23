import { date, index, integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';
import { retailerAccounts } from './store.js';

/**
 * One row per signed-in retailer APP install (guest, signup or login). The app keeps
 * `{id, secret}` and trades it for a fresh access token whenever the previous one expires,
 * so no retailer on a phone ever sees "session expired". The secret itself is only held by
 * the app (sha256 here). Web logins use plain JWTs and have no row.
 *
 * Revoked (not deleted) on logout / termination / staff deactivation / guest claim so the
 * app learns WHY from the refresh call (`revokedReason`); old revoked and idle rows are
 * purged by the session sweep. See shared/sessions/.
 */
export const retailerDeviceSessions = pgTable(
  'retailer_device_sessions',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').references(() => retailerAccounts.id, { onDelete: 'set null' }),
    secretHash: text('secret_hash').notNull(),
    ipHash: text('ip_hash'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    revokedReason: text('revoked_reason'),
  },
  (t) => ({
    accountIdx: index('retailer_device_sessions_account_idx').on(t.accountId),
    lastSeenIdx: index('retailer_device_sessions_last_seen_idx').on(t.lastSeenAt),
  }),
);

/**
 * The only counter mechanism for pre-verification allowances (no rate-limit plugin exists):
 *   scope `store:<id>` + day 1970-01-01 = a store's lifetime usage (guest -> unverified carry over)
 *   scope `ip:<hash>`  + today          = per-IP daily guest mints
 *   scope `global`     + today          = platform-wide daily pre-verification AI budget
 */
export const allowanceCounters = pgTable(
  'allowance_counters',
  {
    scope: text('scope').notNull(),
    day: date('day').notNull(),
    kind: text('kind').notNull(),
    count: integer('count').notNull().default(0),
  },
  (t) => ({ pk: primaryKey({ columns: [t.scope, t.day, t.kind] }) }),
);
