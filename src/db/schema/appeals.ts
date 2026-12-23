/**
 * Store-level appeal thread (suspended / terminated store). Pre-approval applications no longer
 * exist: signup creates the account + store immediately and verification lives in the KYC
 * cycle tables (compliance.ts).
 */
import { relations } from 'drizzle-orm';
import { index, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { retailerStores } from './store.js';

/**
 * Appeal/clarification thread for a suspended or terminated store. The retailer
 * signs in read-only, so they can appeal a suspension/termination and the admin can
 * respond in-band before lifting or upholding.
 */
export const accountAppealMessages = pgTable(
  'account_appeal_messages',
  {
  id: text('id').primaryKey(),
  storeId: text('store_id')
    .notNull()
    .references(() => retailerStores.id, { onDelete: 'cascade' }),
  // 'admin' | 'retailer' | 'system' — text (not enum) for the same forward-compat reason.
  authorKind: text('author_kind').notNull(),
  authorAccountId: text('author_account_id'),
  body: text('body').notNull(),
  attachmentUrls: jsonb('attachment_urls').$type<string[]>(),
  at: timestamp('at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => ({
    storeIdx: index('account_appeal_messages_store_idx').on(t.storeId, t.at),
  }),
);

export const accountAppealMessagesRelations = relations(accountAppealMessages, ({ one }) => ({
  store: one(retailerStores, {
    fields: [accountAppealMessages.storeId],
    references: [retailerStores.id],
  }),
}));
