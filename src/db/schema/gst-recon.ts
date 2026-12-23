/** GSTR-2B imports and the retailer's decisions on them. The matching itself is computed when read. */
import { sql } from 'drizzle-orm';
import { check, index, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import type { TwoBLine } from '@/shared/gst-portal/gstr2b.js';
import { retailerStores } from './store.js';

const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow();

export const gstr2bImports = pgTable(
  'gstr2b_imports',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id')
      .notNull()
      .references(() => retailerStores.id),
    /** YYYY-MM */
    period: text('period').notNull(),
    source: text('source').notNull(),
    fileKey: text('file_key').notNull(),
    sha256: text('sha256').notNull(),
    lines: jsonb('lines').$type<TwoBLine[]>().notNull(),
    skipped: jsonb('skipped').$type<Record<string, number>>().notNull(),
    importedBy: text('imported_by').notNull(),
    createdAt: createdAt(),
    /** A later upload of the same period replaces this one. */
    supersededAt: timestamp('superseded_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => ({
    currentUq: uniqueIndex('gstr2b_imports_current_uq').on(t.storeId, t.period).where(sql`${t.supersededAt} IS NULL`),
    sourceGuard: check('gstr2b_imports_source_guard', sql`${t.source} IN ('json', 'xlsx')`),
  }),
);

/** A month whose 3B has been filed: what it took, so later months take only what is left. */
export const itcFiledMonths = pgTable(
  'itc_filed_months',
  {
    storeId: text('store_id')
      .notNull()
      .references(() => retailerStores.id),
    period: text('period').notNull(),
    claims: jsonb('claims').$type<Record<string, Record<string, number>>>().notNull(),
    worksheet: jsonb('worksheet').$type<Record<string, unknown>>().notNull(),
    filedBy: text('filed_by').notNull(),
    filedAt: timestamp('filed_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.storeId, t.period] }),
  }),
);

/** Keyed by what the document is, not by the upload it arrived in, so a re-upload keeps every decision. */
export const itcDecisions = pgTable(
  'itc_decisions',
  {
    storeId: text('store_id')
      .notNull()
      .references(() => retailerStores.id),
    lineKey: text('line_key').notNull(),
    linkKind: text('link_kind'),
    linkId: text('link_id'),
    claim: text('claim'),
    note: text('note'),
    decidedBy: text('decided_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.storeId, t.lineKey] }),
    // One document of the store's answers at most one line of the portal's.
    linkUq: uniqueIndex('itc_decisions_link_uq').on(t.storeId, t.linkKind, t.linkId).where(sql`${t.linkId} IS NOT NULL`),
    linkGuard: check('itc_decisions_link_guard', sql`(${t.linkKind} IS NULL) = (${t.linkId} IS NULL)`),
    claimGuard: check('itc_decisions_claim_guard', sql`${t.claim} IS NULL OR ${t.claim} IN ('portal', 'books', 'ineligible', 'deferred')`),
    index: index('itc_decisions_store_idx').on(t.storeId),
  }),
);
