import { index, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { retailerAccounts, retailerStores } from './store.js';
import { productListings } from './products.js';
import { bulkMockupJobs } from './bulk-mockups.js';

export type ProductChatMessage = {
  role: 'user' | 'assistant';
  text: string;
  at: string;
  /** Photos the retailer attached to this message (user messages only). */
  imageUrls?: string[];
};

/** Guided-flow memory kept between turns (see product-chat/types.ts GuideState). */
export type ProductChatGuideState = {
  skipped?: string[];
  confirmed?: string[];
  focus?: string | null;
  language?: 'en' | 'hi' | 'hinglish';
  hints?: { categoryIds?: string[]; brandIds?: string[]; colors?: string[]; gender?: 'her' | 'him' | 'unisex' | null };
  analysis?: {
    grouping: 'same_product_angles' | 'color_variants' | 'different_products';
    colors: Array<{ name: string; hex: string | null; photoCount: number }>;
    photoCount: number;
    leftoverCount: number;
    leftoverUrls?: string[];
  } | null;
  aiFilled?: string[];
  /** Edits to a live product, staged until the retailer taps "Update live product". */
  pending?: {
    facts: Record<string, unknown>;
    addPhotos: string[];
    summary: string[];
  } | null;
};

export const productChatSessions = pgTable('product_chat_sessions', {
  id: text('id').primaryKey(),
  retailerId: text('retailer_id').notNull().references(() => retailerAccounts.id),
  storeId: text('store_id').notNull().references(() => retailerStores.id),
  listingId: text('listing_id').references(() => productListings.id, { onDelete: 'set null' }),
  mockupJobId: text('mockup_job_id').references(() => bulkMockupJobs.id, { onDelete: 'set null' }),
  messages: jsonb('messages').$type<ProductChatMessage[]>().notNull().default([]),
  // Set while a chat turn is running (extract -> save). A short lease, not a row lock, so no
  // DB connection is held across the model call; expires on its own if the server dies mid-turn.
  turnLockedUntil: timestamp('turn_locked_until', { withTimezone: true, mode: 'date' }),
  guideState: jsonb('guide_state').$type<ProductChatGuideState>().notNull().default({}),
  publishedAt: timestamp('published_at', { withTimezone: true, mode: 'date' }),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, table => ({ ownerIdx: index('product_chat_sessions_owner_idx').on(table.retailerId, table.updatedAt) }));
