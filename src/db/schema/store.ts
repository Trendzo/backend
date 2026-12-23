import { relations, sql } from 'drizzle-orm';
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import {
  gstScheme,
  pauseVisibility,
  retailerAccountStatus,
  retailerStoreStatus,
  retailerSubRole,
} from './enums.js';

/**
 * Physical store. Carries platform fee + retailer-set fees (delivery override, handling, convenience)
 * which are bound to the store itself; admin-controlled via Delegation Modes (deferred for MVP).
 */
export const retailerStores = pgTable(
  'retailer_stores',
  {
    id: text('id').primaryKey(),
    legalEntityId: text('legal_entity_id').notNull(),
    // The store's NAME as customers and retailers see it. Set at signup; the registered legal
    // entity name (tax documents) is `registeredName`, collected at verification.
    legalName: text('legal_name').notNull(),
    registeredName: text('registered_name'),
    // Verification data (shared/store/seller-identity.ts narrows these for finance code). All
    // null until the owner submits and an admin approves verification; `verifiedAt` is the
    // single switch for "may sell": activation and go-live both require it.
    gstin: text('gstin'),
    pan: text('pan'),
    address: text('address'),
    pincode: text('pincode'),
    stateCode: text('state_code'), // for GST place-of-supply
    verifiedAt: timestamp('verified_at', { withTimezone: true, mode: 'date' }),
    // GST registration scheme. Regular = charges GST + Tax Invoice; composition = Bill of Supply,
    // no GST charged. Drives POS invoice rendering + tax computation.
    gstScheme: gstScheme('gst_scheme').notNull().default('regular'),
    lat: doublePrecision('lat'),
    lng: doublePrecision('lng'),
    openingHours: jsonb('opening_hours').$type<Record<string, { open: string; close: string }[]>>(),
    contactPhone: text('contact_phone'),
    managerName: text('manager_name'),
    galleryImageUrls: jsonb('gallery_image_urls').$type<string[]>(),

    status: retailerStoreStatus('status').notNull().default('onboarding'),
    pauseVisibility: pauseVisibility('pause_visibility'),
    pauseReason: text('pause_reason'),
    pauseUntil: timestamp('pause_until', { withTimezone: true, mode: 'date' }),

    // Suspension attribution. `status` alone distinguishes 'suspended' (reversible
    // admin block) from 'terminated' (relationship ended); these fields record why /
    // when / by whom, and are cleared whenever the store returns to 'active'. All
    // transitions flow through shared/lifecycle/transitions.ts.
    suspendReason: text('suspend_reason'),
    suspendedAt: timestamp('suspended_at', { withTimezone: true, mode: 'date' }),
    suspendedByAccountId: text('suspended_by_account_id'),

    platformFeeBp: integer('platform_fee_bp').notNull(), // basis points
    deliveryOverridePaise: integer('delivery_override_paise'),
    handlingFeePaise: integer('handling_fee_paise').notNull().default(0),
    convenienceFeePaise: integer('convenience_fee_paise').notNull().default(0),
    payoutCadenceDays: integer('payout_cadence_days').notNull().default(15),
    delegationModeEnabled: boolean('delegation_mode_enabled').notNull().default(false),
    // Per-retailer opt-in for the offline POS / counter-billing surface. Admin-controlled
    // (Admin Portal toggle or by approving a retailer activation request). Defaults false —
    // new stores get no POS until enabled. Existing stores backfilled from POS usage.
    posBillingEnabled: boolean('pos_billing_enabled').notNull().default(false),
    // US-6.1.2: per-store low-stock threshold. A variant is "low" when stock <= this
    // value (and > 0). Default 5 matches the legacy hardcoded constant.
    lowStockThreshold: integer('low_stock_threshold').notNull().default(5),

    // Retailer self-serve "stop accepting orders" toggle. NULL = accepting.
    // A future timestamp = closed until that instant, then auto-reopens (lazy at
    // order time + a sweep flips it back). Set to the START of the store's next
    // opening window when the retailer goes offline; cleared to reopen early.
    // Orthogonal to `status`/`pause` (admin) — this is the retailer's own switch.
    orderPauseUntil: timestamp('order_pause_until', { withTimezone: true, mode: 'date' }),

    // Retailer "auto-accept orders" switch. true = a paid order routed to this store
    // is accepted by the platform the moment it is dispatched (no manual accept, no
    // acceptance-window timeout). Default false = retailer accepts each order by hand.
    autoAcceptOrders: boolean('auto_accept_orders').notNull().default(false),

    // How often the store files GSTR-1; decides the default period of the CA export.
    gstFilingFrequency: text('gst_filing_frequency').$type<'monthly' | 'quarterly'>().notNull().default('monthly'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    statusIdx: index('retailer_stores_status_idx').on(t.status),
    legalEntityIdx: index('retailer_stores_legal_entity_idx').on(t.legalEntityId),
    // pause_* fields are only meaningful when status='paused' — ERD CONSTRAINTS rule
    filingFrequencyCheck: check(
      'retailer_stores_gst_filing_frequency',
      sql`${t.gstFilingFrequency} IN ('monthly', 'quarterly')`,
    ),
    pauseGuard: check(
      'retailer_stores_pause_guard',
      sql`${t.status} = 'paused' OR (${t.pauseVisibility} IS NULL AND ${t.pauseReason} IS NULL AND ${t.pauseUntil} IS NULL)`,
    ),
  }),
);

export const bankAccounts = pgTable(
  'bank_accounts',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id')
      .notNull()
      .references(() => retailerStores.id),
    accountNumber: text('account_number').notNull(),
    ifsc: text('ifsc').notNull(),
    legalName: text('legal_name').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    verifiedAt: timestamp('verified_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => ({
    // Only one default bank account per store. Partial unique index.
    defaultIdx: uniqueIndex('bank_accounts_default_per_store_idx')
      .on(t.storeId)
      .where(sql`${t.isDefault} = true`),
  }),
);

/**
 * Retailer accounts. Colocated with retailer_stores so the FK is a real DB constraint
 * without needing a circular ESM import (identity.ts can't both import from store.ts and
 * export retailer_accounts that store.ts imports back).
 *
 * Signup creates the account and its store together (shared/store/workspace.ts), so a real
 * account always has a store. Identity is the phone (OTP login); `email` / `passwordHash` are
 * only set for accounts that use password login (staff, owners who add one) and are null
 * for a guest. The first account of a store is its single owner (partial unique index).
 */
export const retailerAccounts = pgTable(
  'retailer_accounts',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id').references(() => retailerStores.id),
    email: text('email'),
    passwordHash: text('password_hash'), // bcrypt
    legalName: text('legal_name'), // owner / contact person name, collected at verification
    phone: text('phone').notNull(), // '' = not OTP-capable (guest, staff)
    subRole: retailerSubRole('sub_role').notNull().default('owner'),
    status: retailerAccountStatus('status').notNull().default('active'),
    // Termination/closure attribution. Account lifecycle is carried entirely by
    // `status` (guest | active | terminated | closed); these fields record
    // why / when / by whom and are cleared on reinstate/reopen. All transitions flow
    // through shared/lifecycle/transitions.ts.
    suspendReason: text('suspend_reason'),
    suspendedAt: timestamp('suspended_at', { withTimezone: true, mode: 'date' }),
    suspendedByAccountId: text('suspended_by_account_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    emailIdx: uniqueIndex('retailer_accounts_email_idx').on(t.email),
    // 1:1 phone→account so phone-OTP login resolves exactly one account. Partial: staff/access
    // accounts store phone='' (not OTP-capable) and must not collide with each other.
    phoneIdx: uniqueIndex('retailer_accounts_phone_idx')
      .on(t.phone)
      .where(sql`${t.phone} <> ''`),
    // One owner per store. Owner changes go through the admin transfer endpoint, which demotes
    // the previous owner in the same transaction.
    ownerIdx: uniqueIndex('retailer_accounts_one_owner_idx')
      .on(t.storeId)
      .where(sql`${t.subRole} = 'owner'`),
  }),
);

/**
 * Pickup-method slot table. Per (storeId, dayOfWeek 0-6, startTime), capacity.
 * Consumer app picks a slot at checkout; retailer manages availability.
 */
export const storePickupSlots = pgTable(
  'store_pickup_slots',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id')
      .notNull()
      .references(() => retailerStores.id, { onDelete: 'cascade' }),
    dayOfWeek: integer('day_of_week').notNull(),
    startTime: text('start_time').notNull(),
    endTime: text('end_time').notNull(),
    capacity: integer('capacity').notNull().default(1),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    storeDaySlotIdx: uniqueIndex('store_pickup_slots_store_day_slot_idx').on(
      t.storeId,
      t.dayOfWeek,
      t.startTime,
    ),
    dayGuard: check(
      'store_pickup_slots_day_guard',
      sql`${t.dayOfWeek} >= 0 AND ${t.dayOfWeek} <= 6`,
    ),
    capacityGuard: check('store_pickup_slots_capacity_guard', sql`${t.capacity} > 0`),
  }),
);

// ===== Relations =====

export const retailerStoresRelations = relations(retailerStores, ({ many }) => ({
  accounts: many(retailerAccounts),
  bankAccounts: many(bankAccounts),
  pickupSlots: many(storePickupSlots),
}));

export const storePickupSlotsRelations = relations(storePickupSlots, ({ one }) => ({
  store: one(retailerStores, {
    fields: [storePickupSlots.storeId],
    references: [retailerStores.id],
  }),
}));

export const retailerAccountsRelations = relations(retailerAccounts, ({ one }) => ({
  store: one(retailerStores, {
    fields: [retailerAccounts.storeId],
    references: [retailerStores.id],
  }),
}));

export const bankAccountsRelations = relations(bankAccounts, ({ one }) => ({
  store: one(retailerStores, {
    fields: [bankAccounts.storeId],
    references: [retailerStores.id],
  }),
}));

/**
 * Persistent media library — a record of every image a retailer uploads, so the
 * product wizard can offer a Shopify-style "pick from already-uploaded" picker.
 * Soft-deleted only (deletedAt): a URL removed from the library may still be
 * referenced by a live listing/variant, so the Cloudinary asset is never
 * destroyed here.
 */
export const storeMedia = pgTable(
  'store_media',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id')
      .notNull()
      .references(() => retailerStores.id),
    url: text('url').notNull(),
    publicId: text('public_id'),
    folder: text('folder'),
    resourceType: text('resource_type').notNull().default('image'),
    mimetype: text('mimetype'),
    width: integer('width'),
    height: integer('height'),
    bytes: integer('bytes'),
    alt: text('alt'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => ({
    storeCreatedIdx: index('store_media_store_created_idx').on(t.storeId, t.createdAt),
  }),
);

export const storeMediaRelations = relations(storeMedia, ({ one }) => ({
  store: one(retailerStores, {
    fields: [storeMedia.storeId],
    references: [retailerStores.id],
  }),
}));
