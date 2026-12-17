import { date, index, integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';
import { retailerAccounts, retailerStores } from './store.js';

/**
 * Guest workspace (retailer app, try-before-signup). A guest is a hidden placeholder
 * retailer account + store (both status 'guest') so every catalogue / upload / chat
 * endpoint works unchanged; this row ties them to a device credential (`secretHash`).
 *
 * Lifecycle: minted by POST /auth/retailer/guest -> optionally linked to a signup
 * application (`applicationId`) -> claimed (rows moved into the real store, placeholder
 * account + store deleted) on approval or on login to an existing account -> or swept
 * when abandoned. See shared/guest/.
 */
export const guestSessions = pgTable(
  'guest_sessions',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').references(() => retailerAccounts.id, { onDelete: 'set null' }),
    storeId: text('store_id').references(() => retailerStores.id, { onDelete: 'set null' }),
    /** sha256 of the device secret; the secret itself is only ever held by the app. */
    secretHash: text('secret_hash').notNull(),
    ipHash: text('ip_hash'),
    /** Signup application this guest submitted (plain text: no FK, applications outlive guests). */
    applicationId: text('application_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    claimedAt: timestamp('claimed_at', { withTimezone: true, mode: 'date' }),
    claimedStoreId: text('claimed_store_id'),
    claimedVia: text('claimed_via').$type<'application' | 'login'>(),
  },
  (t) => ({
    lastSeenIdx: index('guest_sessions_last_seen_idx').on(t.lastSeenAt),
    applicationIdx: index('guest_sessions_application_idx').on(t.applicationId),
  }),
);

/**
 * The only counter mechanism for guest limits (no rate-limit plugin exists):
 *   scope `g:<guestId>` + day 1970-01-01 = per-guest lifetime usage
 *   scope `ip:<hash>`   + today          = per-IP daily mints
 *   scope `global`      + today          = platform-wide daily guest AI budget
 */
export const guestQuotaCounters = pgTable(
  'guest_quota_counters',
  {
    scope: text('scope').notNull(),
    day: date('day').notNull(),
    kind: text('kind').notNull(),
    count: integer('count').notNull().default(0),
  },
  (t) => ({ pk: primaryKey({ columns: [t.scope, t.day, t.kind] }) }),
);
