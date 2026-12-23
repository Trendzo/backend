import { index, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/** Which trendzonow.com form it came from: Contact page or footer, Store partners, news Updates box. */
export const INQUIRY_KINDS = ['contact', 'store_partner', 'newsletter'] as const;
export type InquiryKind = (typeof INQUIRY_KINDS)[number];

export const INQUIRY_STATUSES = ['new', 'in_progress', 'resolved', 'spam'] as const;
export type InquiryStatus = (typeof INQUIRY_STATUSES)[number];

/**
 * Messages and store-partner applications submitted through the public marketing site
 * (Contact page + Store partners page). Created by the unauthenticated
 * `POST /public/inquiries`; worked from the admin portal at /admin/inquiries.
 *
 * Standalone on purpose (no FKs): a visitor is not an account, and a store-partner lead is not
 * a retailer application until someone onboards them.
 */
export const websiteInquiries = pgTable(
  'website_inquiries',
  {
    id: text('id').primaryKey(),
    /** One of INQUIRY_KINDS. */
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    email: text('email').notNull(),
    phone: text('phone'),
    /** The "Who are you?" answer on the contact form. */
    topic: text('topic'),
    message: text('message').notNull(),
    /** Form-specific extras, e.g. { store, area, sells } for store-partner applications. */
    details: jsonb('details').$type<Record<string, string>>().notNull().default({}),
    /** One of INQUIRY_STATUSES. */
    status: text('status').notNull().default('new'),
    adminNote: text('admin_note'),
    /** admin_accounts.id of whoever last changed the status (soft ref). */
    handledByAdminId: text('handled_by_admin_id'),
    /** HMAC of the caller IP, for rate limiting only; the raw IP is never stored. */
    ipHash: text('ip_hash'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    statusCreatedIdx: index('website_inquiries_status_created_idx').on(t.status, t.createdAt),
    ipCreatedIdx: index('website_inquiries_ip_created_idx').on(t.ipHash, t.createdAt),
  }),
);
