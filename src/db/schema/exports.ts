/**
 * Every file set ClosetX hands a seller (or its own accountant) to file from. The files are private objects;
 * the row records what was produced, by whom, and a hash of each file so a later copy can be checked.
 */
import { index, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { retailerStores } from './store.js';

export type ExportFile = { name: string; key: string; sha256: string; bytes: number; contentType: string };

export const exportRuns = pgTable(
  'export_runs',
  {
    id: text('id').primaryKey(),
    /** Null: ClosetX's own return. */
    storeId: text('store_id').references(() => retailerStores.id),
    period: text('period').notNull(),
    files: jsonb('files').$type<ExportFile[]>().notNull(),
    generatedBy: text('generated_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => ({
    storeIdx: index('export_runs_store_idx').on(t.storeId, t.createdAt),
  }),
);
