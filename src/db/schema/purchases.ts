/** The buy side of a store's books: what things cost, what was bought, what was paid. */
import { sql } from 'drizzle-orm';
import { bigint, check, integer, pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core';
import { variants } from './products.js';
import { retailerStores } from './store.js';

const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow();

/** Weighted-average cost. No row means unknown. Kept off `variants` so it never travels with a variant. */
export const variantCosts = pgTable(
  'variant_costs',
  {
    variantId: text('variant_id')
      .primaryKey()
      .references(() => variants.id, { onDelete: 'cascade' }),
    costPaise: bigint('cost_paise', { mode: 'number' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => ({
    amountGuard: check('variant_costs_amount_guard', sql`${t.costPaise} >= 0`),
  }),
);

export const financeAttachments = pgTable(
  'finance_attachments',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id')
      .notNull()
      .references(() => retailerStores.id),
    key: text('key').notNull(),
    contentType: text('content_type').notNull(),
    bytes: integer('bytes').notNull(),
    uploadedBy: text('uploaded_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => ({
    /** Lets a document's foreign key require that its attachment belongs to the same store. */
    storeIdUq: unique('finance_attachments_store_id_uq').on(t.storeId, t.id),
  }),
);
