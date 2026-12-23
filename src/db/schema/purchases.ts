/** The buy side of a store's books: what things cost, what was bought, what was paid. */
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { orderItems } from './orders.js';
import { posSaleItems } from './pos.js';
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

const money = (name: string) => bigint(name, { mode: 'number' }).notNull().default(0);
const amount = (name: string) => bigint(name, { mode: 'number' }).notNull();

export const suppliers = pgTable(
  'suppliers',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id')
      .notNull()
      .references(() => retailerStores.id),
    name: text('name').notNull(),
    gstin: text('gstin'),
    stateCode: text('state_code').notNull(),
    phone: text('phone'),
    address: text('address'),
    creditDays: integer('credit_days').notNull().default(0),
    openingBalancePaise: money('opening_balance_paise'),
    archivedAt: timestamp('archived_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => ({
    storeIdUq: unique('suppliers_store_id_uq').on(t.storeId, t.id),
    gstinStateGuard: check('suppliers_gstin_state_guard', sql`${t.gstin} IS NULL OR substr(${t.gstin}, 1, 2) = ${t.stateCode}`),
    amountGuard: check('suppliers_amount_guard', sql`${t.creditDays} >= 0 AND ${t.openingBalancePaise} >= 0`),
    gstinUq: uniqueIndex('suppliers_store_gstin_uq')
      .on(t.storeId, t.gstin)
      .where(sql`"gstin" IS NOT NULL`),
  }),
);

export const purchaseBills = pgTable(
  'purchase_bills',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id')
      .notNull()
      .references(() => retailerStores.id),
    supplierId: text('supplier_id'),
    supplierName: text('supplier_name'),
    supplierGstin: text('supplier_gstin'),
    status: text('status', { enum: ['draft', 'posted', 'reversed', 'voided', 'cancelled'] })
      .notNull()
      .default('draft'),
    supplierBillNo: text('supplier_bill_no'),
    billNoNorm: text('bill_no_norm'),
    billDate: text('bill_date'),
    dueDate: text('due_date'),
    fiscalYear: text('fiscal_year'),
    taxSplit: text('tax_split', { enum: ['intra_state', 'inter_state'] })
      .notNull()
      .default('intra_state'),
    reverseCharge: boolean('reverse_charge').notNull().default(false),
    taxablePaise: money('taxable_paise'),
    cgstPaise: money('cgst_paise'),
    sgstPaise: money('sgst_paise'),
    igstPaise: money('igst_paise'),
    cessPaise: money('cess_paise'),
    roundOffPaise: money('round_off_paise'),
    totalPaise: money('total_paise'),
    payablePaise: money('payable_paise'),
    attachmentId: text('attachment_id'),
    note: text('note'),
    clientKey: text('client_key'),
    createdBy: text('created_by').notNull(),
    postedBy: text('posted_by'),
    postedAt: timestamp('posted_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => ({
    storeIdUq: unique('purchase_bills_store_id_uq').on(t.storeId, t.id),
    supplierFk: foreignKey({
      name: 'purchase_bills_supplier_fk',
      columns: [t.storeId, t.supplierId],
      foreignColumns: [suppliers.storeId, suppliers.id],
    }),
    attachmentFk: foreignKey({
      name: 'purchase_bills_attachment_fk',
      columns: [t.storeId, t.attachmentId],
      foreignColumns: [financeAttachments.storeId, financeAttachments.id],
    }),
    supplierNoUq: uniqueIndex('purchase_bills_supplier_no_uq')
      .on(t.storeId, t.supplierId, t.billNoNorm, t.fiscalYear)
      .where(sql`"status" IN ('draft', 'posted') AND "bill_no_norm" IS NOT NULL`),
    clientKeyUq: uniqueIndex('purchase_bills_client_key_uq')
      .on(t.storeId, t.clientKey)
      .where(sql`"client_key" IS NOT NULL`),
    storeDateIdx: index('purchase_bills_store_date_idx').on(t.storeId, t.billDate),
    statusGuard: check('purchase_bills_status_guard', sql`${t.status} IN ('draft', 'posted', 'reversed', 'voided', 'cancelled')`),
    splitGuard: check('purchase_bills_split_guard', sql`${t.taxSplit} IN ('intra_state', 'inter_state')`),
    postedGuard: check(
      'purchase_bills_posted_guard',
      sql`${t.status} NOT IN ('posted', 'reversed', 'voided')
        OR (${t.billDate} IS NOT NULL AND ${t.fiscalYear} IS NOT NULL AND ${t.postedAt} IS NOT NULL
            AND (${t.supplierId} IS NULL OR ${t.billNoNorm} IS NOT NULL))`,
    ),
    unregisteredGuard: check(
      'purchase_bills_unregistered_guard',
      sql`${t.supplierId} IS NOT NULL OR (${t.cgstPaise} = 0 AND ${t.sgstPaise} = 0 AND ${t.igstPaise} = 0 AND ${t.cessPaise} = 0)`,
    ),
    totalGuard: check(
      'purchase_bills_total_guard',
      sql`${t.totalPaise} = ${t.taxablePaise} + ${t.cgstPaise} + ${t.sgstPaise} + ${t.igstPaise} + ${t.cessPaise} + ${t.roundOffPaise}
        AND abs(${t.roundOffPaise}) <= 100
        AND ${t.payablePaise} = CASE WHEN ${t.reverseCharge} THEN ${t.taxablePaise} + ${t.roundOffPaise} ELSE ${t.totalPaise} END
        AND ${t.payablePaise} >= 0`,
    ),
  }),
);

export const purchaseBillLines = pgTable(
  'purchase_bill_lines',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id').notNull(),
    billId: text('bill_id').notNull(),
    position: integer('position').notNull(),
    variantId: text('variant_id'),
    expenseCategory: text('expense_category'),
    description: text('description').notNull(),
    hsn: text('hsn'),
    qty: integer('qty').notNull(),
    unitCostPaise: amount('unit_cost_paise'),
    discountPaise: money('discount_paise'),
    taxablePaise: amount('taxable_paise'),
    /** Null only on a draft: not read off the bill yet. Posting settles it. */
    rateBp: integer('rate_bp'),
    cgstPaise: money('cgst_paise'),
    sgstPaise: money('sgst_paise'),
    igstPaise: money('igst_paise'),
    cessPaise: money('cess_paise'),
    itcStatus: text('itc_status', { enum: ['eligible', 'ineligible', 'deferred'] })
      .notNull()
      .default('eligible'),
  },
  (t) => ({
    billFk: foreignKey({
      name: 'purchase_bill_lines_bill_fk',
      columns: [t.storeId, t.billId],
      foreignColumns: [purchaseBills.storeId, purchaseBills.id],
    }).onDelete('cascade'),
    variantFk: foreignKey({
      name: 'purchase_bill_lines_variant_fk',
      columns: [t.storeId, t.variantId],
      foreignColumns: [variants.storeId, variants.id],
    }),
    billIdx: index('purchase_bill_lines_bill_idx').on(t.billId),
    kindGuard: check('purchase_bill_lines_kind_guard', sql`(${t.variantId} IS NULL) <> (${t.expenseCategory} IS NULL)`),
    itcGuard: check('purchase_bill_lines_itc_guard', sql`${t.itcStatus} IN ('eligible', 'ineligible', 'deferred')`),
    amountGuard: check(
      'purchase_bill_lines_amount_guard',
      sql`${t.qty} > 0 AND ${t.unitCostPaise} >= 0 AND ${t.discountPaise} >= 0 AND ${t.rateBp} >= 0
        AND ${t.taxablePaise} = ${t.qty} * ${t.unitCostPaise} - ${t.discountPaise} AND ${t.taxablePaise} >= 0
        AND ${t.cgstPaise} >= 0 AND ${t.sgstPaise} >= 0 AND ${t.igstPaise} >= 0 AND ${t.cessPaise} >= 0`,
    ),
    variantIdx: index('purchase_bill_lines_variant_idx')
      .on(t.variantId)
      .where(sql`"variant_id" IS NOT NULL`),
  }),
);

export const purchaseReturns = pgTable(
  'purchase_returns',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id').notNull(),
    billId: text('bill_id').notNull(),
    number: text('number').notNull(),
    returnDate: text('return_date').notNull(),
    supplierNoteNo: text('supplier_note_no'),
    supplierNoteDate: text('supplier_note_date'),
    reason: text('reason'),
    taxablePaise: amount('taxable_paise'),
    cgstPaise: amount('cgst_paise'),
    sgstPaise: amount('sgst_paise'),
    igstPaise: amount('igst_paise'),
    cessPaise: amount('cess_paise'),
    totalPaise: amount('total_paise'),
    payableReductionPaise: amount('payable_reduction_paise'),
    clientKey: text('client_key'),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => ({
    billFk: foreignKey({
      name: 'purchase_returns_bill_fk',
      columns: [t.storeId, t.billId],
      foreignColumns: [purchaseBills.storeId, purchaseBills.id],
    }),
    numberUq: unique('purchase_returns_number_uq').on(t.storeId, t.number),
    billIdx: index('purchase_returns_bill_idx').on(t.billId),
    amountGuard: check('purchase_returns_amount_guard', sql`${t.payableReductionPaise} >= 0 AND ${t.totalPaise} >= 0`),
    clientKeyUq: uniqueIndex('purchase_returns_client_key_uq')
      .on(t.storeId, t.clientKey)
      .where(sql`"client_key" IS NOT NULL`),
  }),
);

export const purchaseReturnLines = pgTable(
  'purchase_return_lines',
  {
    id: text('id').primaryKey(),
    returnId: text('return_id')
      .notNull()
      .references(() => purchaseReturns.id, { onDelete: 'cascade' }),
    billLineId: text('bill_line_id')
      .notNull()
      .references(() => purchaseBillLines.id),
    qty: integer('qty').notNull(),
    taxablePaise: amount('taxable_paise'),
    cgstPaise: amount('cgst_paise'),
    sgstPaise: amount('sgst_paise'),
    igstPaise: amount('igst_paise'),
    cessPaise: amount('cess_paise'),
  },
  (t) => ({
    lineIdx: index('purchase_return_lines_line_idx').on(t.billLineId),
    qtyGuard: check('purchase_return_lines_qty_guard', sql`${t.qty} > 0`),
  }),
);

export const supplierPayments = pgTable(
  'supplier_payments',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id')
      .notNull()
      .references(() => retailerStores.id),
    supplierId: text('supplier_id'),
    direction: text('direction', { enum: ['out', 'in'] }).notNull().default('out'),
    amountPaise: amount('amount_paise'),
    method: text('method', { enum: ['cash', 'upi', 'bank', 'cheque'] }).notNull(),
    fromDrawer: boolean('from_drawer').notNull().default(false),
    reference: text('reference'),
    paidDate: text('paid_date').notNull(),
    expenseBillId: text('expense_bill_id').references(() => purchaseBills.id),
    voidedAt: timestamp('voided_at', { withTimezone: true, mode: 'date' }),
    voidedBy: text('voided_by'),
    voidReason: text('void_reason'),
    clientKey: text('client_key'),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => ({
    storeIdUq: unique('supplier_payments_store_id_uq').on(t.storeId, t.id),
    supplierFk: foreignKey({
      name: 'supplier_payments_supplier_fk',
      columns: [t.storeId, t.supplierId],
      foreignColumns: [suppliers.storeId, suppliers.id],
    }),
    directionGuard: check('supplier_payments_direction_guard', sql`${t.direction} IN ('out', 'in')`),
    methodGuard: check('supplier_payments_method_guard', sql`${t.method} IN ('cash', 'upi', 'bank', 'cheque')`),
    amountGuard: check('supplier_payments_amount_guard', sql`${t.amountPaise} > 0`),
    drawerGuard: check('supplier_payments_drawer_guard', sql`NOT ${t.fromDrawer} OR ${t.method} = 'cash'`),
    partyGuard: check('supplier_payments_party_guard', sql`${t.supplierId} IS NOT NULL OR ${t.expenseBillId} IS NOT NULL`),
    supplierIdx: index('supplier_payments_supplier_idx').on(t.storeId, t.supplierId, t.paidDate),
    clientKeyUq: uniqueIndex('supplier_payments_client_key_uq')
      .on(t.storeId, t.clientKey)
      .where(sql`"client_key" IS NOT NULL`),
  }),
);

export const supplierPaymentAllocations = pgTable(
  'supplier_payment_allocations',
  {
    paymentId: text('payment_id').notNull(),
    billId: text('bill_id').notNull(),
    storeId: text('store_id').notNull(),
    amountPaise: amount('amount_paise'),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.paymentId, t.billId] }),
    paymentFk: foreignKey({
      name: 'supplier_payment_allocations_payment_fk',
      columns: [t.storeId, t.paymentId],
      foreignColumns: [supplierPayments.storeId, supplierPayments.id],
    }),
    billFk: foreignKey({
      name: 'supplier_payment_allocations_bill_fk',
      columns: [t.storeId, t.billId],
      foreignColumns: [purchaseBills.storeId, purchaseBills.id],
    }),
    amountGuard: check('supplier_payment_allocations_amount_guard', sql`${t.amountPaise} > 0`),
    billIdx: index('supplier_payment_allocations_bill_idx').on(t.billId),
  }),
);

/** What each sold unit had cost when it was sold; no row means unknown then. Apart from the sale rows, which buyers read. */
export const orderItemCosts = pgTable(
  'order_item_costs',
  {
    orderItemId: text('order_item_id')
      .primaryKey()
      .references(() => orderItems.id, { onDelete: 'cascade' }),
    unitCostPaise: bigint('unit_cost_paise', { mode: 'number' }).notNull(),
  },
  (t) => ({
    amountGuard: check('order_item_costs_amount_guard', sql`${t.unitCostPaise} >= 0`),
  }),
);

export const posSaleItemCosts = pgTable(
  'pos_sale_item_costs',
  {
    posSaleItemId: text('pos_sale_item_id')
      .primaryKey()
      .references(() => posSaleItems.id, { onDelete: 'cascade' }),
    unitCostPaise: bigint('unit_cost_paise', { mode: 'number' }).notNull(),
  },
  (t) => ({
    amountGuard: check('pos_sale_item_costs_amount_guard', sql`${t.unitCostPaise} >= 0`),
  }),
);
