import { relations, sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  smallint,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import {
  billingStatementStatus,
  earlyDisbursementStatus,
  gstReturnKind,
  gstReturnStatus,
  invoiceKind,
  invoiceStatus,
  payoutAdjustmentDirection,
  payoutAdjustmentKind,
  payoutHoldStatus,
  payoutStatus,
  postPayoutRecoveryStatus,
  taxSplitKind,
} from './enums.js';
import { bankAccounts, retailerStores } from './store.js';
import { orders } from './orders.js';
import { refunds } from './refunds.js';

/**
 * Tax invoices and bills of supply. Numbering is per-(legal_entity, FY, series) — sequence
 * counter lives in `invoiceSequenceCounters`. The composite uniqueness on
 * (legal_entity_id, fiscal_year, series, sequence_no) is the source of truth that the
 * counter feeds; never derive the human-readable invoice number from anything else.
 *
 * PII LEGAL HOLD: consumer_*_snap fields here are exempt from the order PII scrub.
 * Indian GST rules require invoices be reproducible as-issued for ~8 years.
 */
export const invoices = pgTable(
  'invoices',
  {
    id: text('id').primaryKey(),
    kind: invoiceKind('kind').notNull(),
    legalEntityId: text('legal_entity_id').notNull(),
    fiscalYear: text('fiscal_year').notNull(), // "2026-27"
    series: text('series').notNull(), // e.g. "TAX-A", "BOS-A"
    sequenceNo: integer('sequence_no').notNull(),
    // {SERIES}/{FY4}/{SEQ6}, e.g. INV/2627/000123. Unique per legal entity.
    invoiceNumber: text('invoice_number').notNull(),
    /**
     * 1 = legacy documents (old numbering pattern, TCS folded into the total).
     * 2 = issued under the Phase 5 rules: the number format below is enforced.
     */
    calcVersion: smallint('calc_version').notNull().default(1),
    // A supplementary invoice covers exactly one held item; one held item is invoiced once.
    heldItemId: text('held_item_id'),

    // Nullable: an invoice belongs to EITHER a marketplace order OR an offline POS
    // (counter) sale, never both. The check constraint below enforces exactly-one.
    orderId: text('order_id').references(() => orders.id),
    // Soft FK to pos_sales (kept plain to avoid an invoices<->pos_sales import cycle;
    // the hard FK lives on pos_sales.invoiceId). Set for kind = 'pos_tax_invoice'.
    posSaleId: text('pos_sale_id'),
    // A commission invoice covers one payout (one per store per cycle); it is issued when the payout completes.
    payoutId: text('payout_id').references(() => payouts.id),
    storeId: text('store_id')
      .notNull()
      .references(() => retailerStores.id),

    // PII LEGAL HOLD — never scrubbed (Order *_snap is scrubbed; Invoice is exempt)
    consumerNameSnap: text('consumer_name_snap').notNull(),
    consumerBillingAddressSnap: text('consumer_billing_address_snap').notNull(),
    consumerGstinSnap: text('consumer_gstin_snap'), // B2B only
    storeLegalNameSnap: text('store_legal_name_snap').notNull(),
    storeAddressSnap: text('store_address_snap').notNull(),
    storeGstinSnap: text('store_gstin_snap').notNull(),
    storeStateCodeSnap: text('store_state_code_snap').notNull(),

    // Totals (paise)
    subtotalPaise: integer('subtotal_paise').notNull(),
    discountPaise: integer('discount_paise').notNull().default(0),
    taxableValuePaise: integer('taxable_value_paise').notNull(),
    // Rules 2 documents: the part of the total ClosetX pays the seller ("paid by ClosetX": a platform-funded
    // discount and the GST on it). The customer's own payment is total - this.
    platformFundedPaise: integer('platform_funded_paise').notNull().default(0),
    // Rounding to the whole rupee (counter bills). 0 for online orders, which are exact to the paisa.
    roundOffPaise: integer('round_off_paise').notNull().default(0),
    taxSplitKind: taxSplitKind('tax_split_kind').notNull(),
    /** State code the supply is made in: the seller's own state within the state, the buyer's state across states. */
    placeOfSupply: text('place_of_supply'),
    cgstPaise: integer('cgst_paise').notNull().default(0),
    sgstPaise: integer('sgst_paise').notNull().default(0),
    igstPaise: integer('igst_paise').notNull().default(0),
    tcsPaise: integer('tcs_paise').notNull().default(0),
    // Mirrors orders.tcs_rate_bp_snap so the invoice is reproducible after platform_config
    // tcs_rate_bp is edited. Read from the order at invoice issuance, never live config.
    // Default exists for migration backfill only.
    tcsRateBpSnap: integer('tcs_rate_bp_snap').notNull().default(100),
    grandTotalPaise: integer('grand_total_paise').notNull(),

    // Legacy public URL (pre-0099 documents). New PDFs are private: see pdfKey.
    pdfUrl: text('pdf_url'),
    pdfKey: text('pdf_key'),
    status: invoiceStatus('status').notNull().default('draft'),
    issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    seqUniqueIdx: uniqueIndex('invoices_seq_unique_idx').on(
      t.legalEntityId,
      t.fiscalYear,
      t.series,
      t.sequenceNo,
    ),
    // A number is unique per seller: the tax authority's view of "a document".
    entityNumberUniq: uniqueIndex('invoices_entity_number_uniq').on(t.legalEntityId, t.invoiceNumber),
    // One tax invoice per order; a supplementary invoice is keyed by its held item instead.
    taxPerOrderUniq: uniqueIndex('invoices_tax_per_order_uniq')
      .on(t.orderId)
      .where(sql`${t.kind} = 'tax_invoice'`),
    commissionPerOrderUniq: uniqueIndex('invoices_commission_per_order_uniq')
      .on(t.orderId)
      .where(sql`${t.kind} = 'commission_invoice'`),
    heldItemUniq: uniqueIndex('invoices_held_item_uniq')
      .on(t.heldItemId)
      .where(sql`${t.heldItemId} IS NOT NULL`),
    numberFormatGuard: check(
      'invoices_number_format_guard',
      sql`${t.calcVersion} < 2 OR ${t.invoiceNumber} ~ '^[A-Z]{3}/[0-9]{4}/[0-9]{6}$'`,
    ),
    commissionPerPayoutUniq: uniqueIndex('invoices_commission_per_payout_uniq')
      .on(t.payoutId)
      .where(sql`${t.kind} = 'commission_invoice' AND ${t.payoutId} IS NOT NULL`),
    payoutIdx: index('invoices_payout_idx').on(t.payoutId),
    orderIdx: index('invoices_order_idx').on(t.orderId),
    // One invoice per counter sale: a racing finalise can never mint a second one.
    posSaleIdx: uniqueIndex('invoices_pos_sale_uniq')
      .on(t.posSaleId)
      .where(sql`${t.posSaleId} IS NOT NULL`),
    storeIdx: index('invoices_store_idx').on(t.storeId),
    // An invoice has exactly one source: a marketplace order, a POS sale, or a payout (commission).
    sourceGuard: check(
      'invoices_source_guard',
      sql`num_nonnulls(${t.orderId}, ${t.posSaleId}, ${t.payoutId}) = 1`,
    ),
    // GST split must match jurisdiction — same invariant as orders. Legacy documents folded TCS into
    // the total; documents issued under rules 2 do not (TCS is a memo: it is withheld from the seller's
    // payout, never charged to the buyer), and their total is exactly taxable + tax + round-off.
    placeOfSupplySplit: check(
      'invoices_place_of_supply_split',
      sql`(${t.taxSplitKind} = 'intra_state' AND ${t.placeOfSupply} = ${t.storeStateCodeSnap}) OR ${t.taxSplitKind} = 'inter_state'`,
    ),
    gstSplitGuard: check(
      'invoices_gst_split_guard',
      sql`${t.calcVersion} < 2 AND (
          (${t.taxSplitKind} = 'intra_state'
            AND ${t.igstPaise} = 0
            AND ${t.cgstPaise} + ${t.sgstPaise} + ${t.taxableValuePaise} >= 0
            AND ${t.cgstPaise} + ${t.sgstPaise} = ${t.grandTotalPaise} - ${t.subtotalPaise} + ${t.discountPaise} - ${t.tcsPaise})
          OR (${t.taxSplitKind} = 'inter_state'
            AND ${t.cgstPaise} = 0
            AND ${t.sgstPaise} = 0
            AND ${t.igstPaise} = ${t.grandTotalPaise} - ${t.subtotalPaise} + ${t.discountPaise} - ${t.tcsPaise})
        ) OR ${t.calcVersion} >= 2 AND (
          ${t.taxableValuePaise} = ${t.subtotalPaise} - ${t.discountPaise}
          AND ${t.grandTotalPaise} = ${t.taxableValuePaise} + ${t.cgstPaise} + ${t.sgstPaise} + ${t.igstPaise} + ${t.roundOffPaise}
          AND ((${t.taxSplitKind} = 'intra_state' AND ${t.igstPaise} = 0)
            OR (${t.taxSplitKind} = 'inter_state' AND ${t.cgstPaise} = 0 AND ${t.sgstPaise} = 0))
        )`,
    ),
    platformFundedGuard: check(
      'invoices_platform_funded_guard',
      sql`${t.platformFundedPaise} >= 0 AND ${t.platformFundedPaise} <= ${t.grandTotalPaise}`,
    ),
  }),
);

/**
 * Counter for invoice numbering. Read with SELECT FOR UPDATE inside the issuance txn,
 * increment, then insert the invoice — guarantees no gaps within a series.
 */
export const invoiceSequenceCounters = pgTable(
  'invoice_sequence_counters',
  {
    legalEntityId: text('legal_entity_id').notNull(),
    fiscalYear: text('fiscal_year').notNull(),
    series: text('series').notNull(),
    lastSeq: integer('last_seq').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.legalEntityId, t.fiscalYear, t.series] }),
  }),
);

/**
 * Credit note: parallel sequence to the parent invoice. Carries its own PII legal-hold snap
 * fields (mirrors the invoice). Written when an accepted refund needs to back out tax/TCS.
 */
export const creditNotes = pgTable(
  'credit_notes',
  {
    id: text('id').primaryKey(),
    parentInvoiceId: text('parent_invoice_id')
      .notNull()
      .references(() => invoices.id),
    refundId: text('refund_id').references(() => refunds.id),
    legalEntityId: text('legal_entity_id').notNull(),
    fiscalYear: text('fiscal_year').notNull(),
    series: text('series').notNull(),
    sequenceNo: integer('sequence_no').notNull(),
    creditNoteNumber: text('credit_note_number').notNull(),
    // 1 = legacy numbering; 2 = {SERIES}/{FY4}/{SEQ6} enforced below.
    calcVersion: smallint('calc_version').notNull().default(1),

    // PII LEGAL HOLD
    consumerNameSnap: text('consumer_name_snap').notNull(),
    consumerBillingAddressSnap: text('consumer_billing_address_snap').notNull(),
    consumerGstinSnap: text('consumer_gstin_snap'),

    reason: text('reason').notNull(),
    subtotalReversedPaise: integer('subtotal_reversed_paise').notNull(),
    taxReversedPaise: integer('tax_reversed_paise').notNull(),
    tcsReversedPaise: integer('tcs_reversed_paise').notNull().default(0),
    // Rules 2 notes: the tax reversed, by head (sums of the credit_note_lines).
    cgstReversedPaise: integer('cgst_reversed_paise').notNull().default(0),
    sgstReversedPaise: integer('sgst_reversed_paise').notNull().default(0),
    igstReversedPaise: integer('igst_reversed_paise').notNull().default(0),
    // Signed: a counter sale is paid rounded to the rupee, and its credit note gives back the same figure.
    roundOffReversedPaise: integer('round_off_reversed_paise').notNull().default(0),
    grandTotalReversedPaise: integer('grand_total_reversed_paise').notNull(),
    pdfUrl: text('pdf_url'),
    pdfKey: text('pdf_key'),

    issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    seqUniqueIdx: uniqueIndex('credit_notes_seq_unique_idx').on(
      t.legalEntityId,
      t.fiscalYear,
      t.series,
      t.sequenceNo,
    ),
    parentInvoiceIdx: index('credit_notes_parent_invoice_idx').on(t.parentInvoiceId),
    entityNumberUniq: uniqueIndex('credit_notes_entity_number_uniq').on(t.legalEntityId, t.creditNoteNumber),
    // A refund is credited once. POS credit notes carry no refund row.
    refundUniq: uniqueIndex('credit_notes_refund_uniq')
      .on(t.refundId)
      .where(sql`${t.refundId} IS NOT NULL`),
    numberFormatGuard: check(
      'credit_notes_number_format_guard',
      sql`${t.calcVersion} < 2 OR ${t.creditNoteNumber} ~ '^[A-Z]{3}/[0-9]{4}/[0-9]{6}$'`,
    ),
    moneyGuard: check(
      'credit_notes_money_guard',
      sql`${t.calcVersion} < 2 OR (
        ${t.taxReversedPaise} = ${t.cgstReversedPaise} + ${t.sgstReversedPaise} + ${t.igstReversedPaise}
        AND ${t.grandTotalReversedPaise} = ${t.subtotalReversedPaise} + ${t.taxReversedPaise} + ${t.roundOffReversedPaise}
      )`,
    ),
  }),
);

/**
 * The lines of an invoice, as issued. The PDF, the GST reports and every credit note read THESE rows,
 * never the order they came from, so a document always reproduces exactly as it was issued.
 * `taxable = gross - discount` (discount = what the SELLER gave up; a ClosetX-funded discount is not
 * one) and `line_total = taxable + cgst + sgst + igst`, per line.
 */
export const invoiceLines = pgTable(
  'invoice_lines',
  {
    id: text('id').primaryKey(),
    invoiceId: text('invoice_id')
      .notNull()
      .references(() => invoices.id),
    lineNo: smallint('line_no').notNull(),
    // What the line came from: an order item or a counter-sale item (commission lines have neither).
    orderItemId: text('order_item_id'),
    posSaleItemId: text('pos_sale_item_id'),
    // The order a service line (a commission) is for; goods lines name their order item instead.
    orderId: text('order_id').references(() => orders.id),
    description: text('description').notNull(),
    hsn: text('hsn'),
    uqc: text('uqc'),
    qty: integer('qty').notNull(),
    unitPricePaise: integer('unit_price_paise').notNull(),
    grossPaise: integer('gross_paise').notNull(),
    discountPaise: integer('discount_paise').notNull().default(0),
    taxableValuePaise: integer('taxable_value_paise').notNull(),
    gstRateBp: integer('gst_rate_bp').notNull(),
    cgstPaise: integer('cgst_paise').notNull().default(0),
    sgstPaise: integer('sgst_paise').notNull().default(0),
    igstPaise: integer('igst_paise').notNull().default(0),
    lineTotalPaise: integer('line_total_paise').notNull(),
  },
  (t) => ({
    invoiceLineUniq: uniqueIndex('invoice_lines_invoice_line_uniq').on(t.invoiceId, t.lineNo),
    orderItemIdx: index('invoice_lines_order_item_idx').on(t.orderItemId),
    posSaleItemIdx: index('invoice_lines_pos_sale_item_idx').on(t.posSaleItemId),
    orderIdx: index('invoice_lines_order_idx').on(t.orderId),
    mathGuard: check(
      'invoice_lines_math_guard',
      sql`${t.qty} > 0
        AND ${t.taxableValuePaise} = ${t.grossPaise} - ${t.discountPaise}
        AND ${t.lineTotalPaise} = ${t.taxableValuePaise} + ${t.cgstPaise} + ${t.sgstPaise} + ${t.igstPaise}`,
    ),
  }),
);

/**
 * What a credit note reverses, line by line. The tax and taxable value come from the invoice line (pro
 * rata for a part quantity), never recomputed. A trigger (credit_note_lines_guard) refuses any insert that
 * would credit more than the invoice line carries, in total over all its credit notes.
 */
export const creditNoteLines = pgTable(
  'credit_note_lines',
  {
    id: text('id').primaryKey(),
    creditNoteId: text('credit_note_id')
      .notNull()
      .references(() => creditNotes.id),
    invoiceLineId: text('invoice_line_id')
      .notNull()
      .references(() => invoiceLines.id),
    qty: integer('qty').notNull(),
    taxableValuePaise: integer('taxable_value_paise').notNull(),
    cgstPaise: integer('cgst_paise').notNull().default(0),
    sgstPaise: integer('sgst_paise').notNull().default(0),
    igstPaise: integer('igst_paise').notNull().default(0),
    lineTotalPaise: integer('line_total_paise').notNull(),
  },
  (t) => ({
    noteLineUniq: uniqueIndex('credit_note_lines_note_line_uniq').on(t.creditNoteId, t.invoiceLineId),
    invoiceLineIdx: index('credit_note_lines_invoice_line_idx').on(t.invoiceLineId),
    mathGuard: check(
      'credit_note_lines_math_guard',
      sql`${t.qty} >= 0 AND ${t.taxableValuePaise} >= 0
        AND ${t.lineTotalPaise} = ${t.taxableValuePaise} + ${t.cgstPaise} + ${t.sgstPaise} + ${t.igstPaise}`,
    ),
  }),
);

/**
 * Retailer payout per cycle. Aggregates kept-order revenue net of platform commission,
 * GST on commission (TCS), and held refunds. `gatewayPayoutId` is the bank-transfer
 * reference once initiated.
 */
export const payouts = pgTable(
  'payouts',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id')
      .notNull()
      .references(() => retailerStores.id),
    cycleStart: timestamp('cycle_start', { withTimezone: true, mode: 'date' }).notNull(),
    cycleEnd: timestamp('cycle_end', { withTimezone: true, mode: 'date' }).notNull(),
    // bigint — payout aggregates can grow past the 32-bit signed ceiling for high-volume stores.
    grossPaise: bigint('gross_paise', { mode: 'bigint' }).notNull(),
    commissionPaise: bigint('commission_paise', { mode: 'bigint' }).notNull(),
    commissionTaxPaise: bigint('commission_tax_paise', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    /**
     * Discounts the PLATFORM funded on this cycle's orders, reimbursed to the retailer.
     *
     * A coupon or loyalty redemption reduces `orders.grandTotalPaise`, so paying out on
     * that figure alone made the retailer fund every promotion Trendzo ran. Kept as its
     * own column rather than folded into `grossPaise`: gross must keep matching the sum
     * of order grand totals, and the retailer's statement has to show this as a distinct
     * line or the payout looks like it was computed from thin air.
     */
    discountReimbursementPaise: bigint('discount_reimbursement_paise', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    refundsHeldPaise: bigint('refunds_held_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    adjustmentsPaise: bigint('adjustments_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    netPaise: bigint('net_paise', { mode: 'bigint' }).notNull(),
    // §18 — sum of active payout_holds bound to this payout at creation time.
    disputeHoldPaise: bigint('dispute_hold_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    bankAccountId: text('bank_account_id')
      .notNull()
      .references(() => bankAccounts.id),
    status: payoutStatus('status').notNull().default('pending'),
    /**
     * 1 = legacy (built by the old delivered-window selector; columns are not decomposable),
     * 2 = built from `payout_orders`. The component CHECKs apply to version 2 only.
     */
    calcVersion: smallint('calc_version').notNull().default(2),
    // Order fees the platform keeps (delivery + handling + convenience). Never retailer money.
    feesWithheldPaise: bigint('fees_withheld_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    // Customer-paid value of items that were returned: not part of what the store sold.
    returnedItemsPaise: bigint('returned_items_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    // Cash the store itself collected (counter / store-handled COD): already in its hands.
    storeCashHeldPaise: bigint('store_cash_held_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    tcsPaise: bigint('tcs_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    tdsPaise: bigint('tds_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    // Signed: dispute-liability adjustments only (credit +, debit -).
    disputeLiabilitiesPaise: bigint('dispute_liabilities_paise', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    // Debits for refunds/returns that landed after the order was already paid.
    recoveriesPaise: bigint('recoveries_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    // A negative cycle pays 0 and hands its shortfall to the next one via these two columns.
    carriedInPaise: bigint('carried_in_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    carriedForwardPaise: bigint('carried_forward_paise', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    statementUrl: text('statement_url'),
    gatewayPayoutId: text('gateway_payout_id'),
    // §18 — bank reconciliation metadata (set on mark-complete).
    bankConfirmationRef: text('bank_confirmation_ref'),
    bankConfirmedAt: timestamp('bank_confirmed_at', { withTimezone: true, mode: 'date' }),
    // An imported bank statement line matched this payout's UTR and amount (proof money moved).
    statementMatchedAt: timestamp('statement_matched_at', { withTimezone: true, mode: 'date' }),
    // §18 — failure reason + retry chain.
    failureReason: text('failure_reason'),
    retryCount: integer('retry_count').notNull().default(0),
    previousPayoutId: text('previous_payout_id'),
    initiatedAt: timestamp('initiated_at', { withTimezone: true, mode: 'date' }),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    // ERD hot index: payout(store_id, status, cycle_end) — drives the retailer payouts dashboard
    storeStatusCycleIdx: index('payouts_store_status_cycle_idx').on(
      t.storeId,
      t.status,
      t.cycleEnd,
    ),
    cycleRangeGuard: check('payouts_cycle_range_guard', sql`${t.cycleEnd} > ${t.cycleStart}`),
    grossNonNegativeGuard: check('payouts_gross_non_negative', sql`${t.grossPaise} >= 0`),
    completedAtGuard: check(
      'payouts_completed_at_guard',
      sql`${t.status} <> 'completed' OR ${t.completedAt} IS NOT NULL`,
    ),
    // net_paise is what is wired (never negative); carried_forward_paise is the shortfall a
    // negative cycle hands on, so net - carried_forward is the signed sum of the components.
    netComponentsGuard: check(
      'payouts_v2_net_components_guard',
      sql`${t.calcVersion} < 2
        OR (
          ${t.netPaise} >= 0
          AND ${t.carriedForwardPaise} >= 0
          AND (${t.netPaise} = 0 OR ${t.carriedForwardPaise} = 0)
          AND ${t.netPaise} - ${t.carriedForwardPaise} =
              ${t.grossPaise} - ${t.feesWithheldPaise} - ${t.returnedItemsPaise} + ${t.discountReimbursementPaise}
              - ${t.storeCashHeldPaise} - ${t.commissionPaise} - ${t.commissionTaxPaise} - ${t.tcsPaise} - ${t.tdsPaise}
              - ${t.refundsHeldPaise} - ${t.disputeHoldPaise} + ${t.adjustmentsPaise}
              + ${t.disputeLiabilitiesPaise} - ${t.recoveriesPaise} - ${t.carriedInPaise}
        )`,
    ),
    bankRefUniq: uniqueIndex('payouts_bank_ref_uniq')
      .on(t.bankConfirmationRef)
      .where(sql`${t.bankConfirmationRef} IS NOT NULL AND ${t.calcVersion} >= 2`),
    bankRefGuard: check(
      'payouts_v2_bank_ref_guard',
      sql`${t.calcVersion} < 2
        OR (
          (${t.bankConfirmationRef} IS NULL OR ${t.bankConfirmationRef} ~ '^[A-Z0-9]{12,22}$')
          AND (${t.status} <> 'completed' OR ${t.netPaise} = 0 OR ${t.bankConfirmationRef} IS NOT NULL)
        )`,
    ),
    // One live payout per (store, cycle end); failed/superseded/cancelled ones free the slot.
    liveCycleEndUniq: uniqueIndex('payouts_store_cycle_end_live_uniq')
      .on(t.storeId, t.cycleEnd)
      .where(sql`${t.calcVersion} >= 2 AND ${t.status} NOT IN ('failed', 'superseded', 'cancelled')`),
    // A failed payout can be retried once.
    previousPayoutUniq: uniqueIndex('payouts_previous_payout_uniq')
      .on(t.previousPayoutId)
      .where(sql`${t.previousPayoutId} IS NOT NULL AND ${t.calcVersion} >= 2`),
  }),
);

/**
 * History that could not be proven during reconstruction of legacy payouts (see
 * shared/settlement/reconstruct.ts): a payout whose orders do not add up to its gross, or an
 * order that two payouts both claim. Reported for an admin; never acted on automatically.
 */
export const settlementExceptions = pgTable(
  'settlement_exceptions',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    payoutId: text('payout_id')
      .notNull()
      .references(() => payouts.id),
    storeId: text('store_id')
      .notNull()
      .references(() => retailerStores.id),
    expectedPaise: bigint('expected_paise', { mode: 'bigint' }).notNull(),
    foundPaise: bigint('found_paise', { mode: 'bigint' }).notNull(),
    orderIds: jsonb('order_ids').$type<string[]>().notNull(),
    status: text('status').notNull().default('open'),
    resolutionNote: text('resolution_note'),
    resolvedBy: text('resolved_by'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => ({
    kindPayoutUniq: uniqueIndex('settlement_exceptions_kind_payout_uniq').on(t.kind, t.payoutId),
    storeStatusIdx: index('settlement_exceptions_store_status_idx').on(t.storeId, t.status),
    kindGuard: check(
      'settlement_exceptions_kind_guard',
      sql`${t.kind} IN ('reconstruction_mismatch', 'duplicate_payment')`,
    ),
    statusGuard: check(
      'settlement_exceptions_status_guard',
      sql`(${t.status} = 'open' AND ${t.resolvedAt} IS NULL)
        OR (${t.status} = 'resolved' AND ${t.resolvedAt} IS NOT NULL AND ${t.resolutionNote} IS NOT NULL)`,
    ),
  }),
);

/**
 * Which payout paid which order. PRIMARY KEY (order_id) is the double-payment guard: an order
 * can belong to one payout, ever. Figures are the order's settlement at payout time, so a
 * payout is exactly the sum of its rows and a statement can be rebuilt from them.
 */
export const payoutOrders = pgTable(
  'payout_orders',
  {
    orderId: text('order_id')
      .primaryKey()
      .references(() => orders.id),
    payoutId: text('payout_id')
      .notNull()
      .references(() => payouts.id),
    storeId: text('store_id')
      .notNull()
      .references(() => retailerStores.id),
    calcVersion: smallint('calc_version').notNull().default(2),
    grossPaise: bigint('gross_paise', { mode: 'bigint' }).notNull(),
    feesWithheldPaise: bigint('fees_withheld_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    returnedItemsPaise: bigint('returned_items_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    reimbursementPaise: bigint('reimbursement_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    storeCashHeldPaise: bigint('store_cash_held_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    commissionPaise: bigint('commission_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    commissionTaxPaise: bigint('commission_tax_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    tcsPaise: bigint('tcs_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    // The rate the TCS above was taken at (the order's snapshot): a later rate change never rewrites a payout.
    tcsRateBpSnap: integer('tcs_rate_bp_snap').notNull().default(0),
    // TDS and the rule it was taken under, so recomputing a paid order gives the figure that was paid.
    tdsPaise: bigint('tds_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    tdsRateBpSnap: integer('tds_rate_bp_snap').notNull().default(0),
    tdsBaseSnap: text('tds_base_snap', { enum: ['taxable', 'gross'] }),
    /** The amount the TDS was taken on (0 when none was). */
    tdsBasePaise: bigint('tds_base_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    refundsPaise: bigint('refunds_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    netPaise: bigint('net_paise', { mode: 'bigint' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => ({
    payoutIdx: index('payout_orders_payout_idx').on(t.payoutId),
    storeIdx: index('payout_orders_store_idx').on(t.storeId),
    netGuard: check(
      'payout_orders_v2_net_guard',
      sql`${t.calcVersion} < 2
        OR ${t.netPaise} =
           ${t.grossPaise} - ${t.feesWithheldPaise} - ${t.returnedItemsPaise} + ${t.reimbursementPaise}
           - ${t.storeCashHeldPaise} - ${t.commissionPaise} - ${t.commissionTaxPaise} - ${t.tcsPaise}
           - ${t.tdsPaise} - ${t.refundsPaise}`,
    ),
    tdsSnapshotGuard: check(
      'payout_orders_tds_snapshot',
      sql`${t.tdsPaise} = 0 OR (${t.tdsRateBpSnap} > 0 AND ${t.tdsBaseSnap} IN ('taxable', 'gross'))`,
    ),
  }),
);

/**
 * GST return file records. One row per (period, kind). Admin triggers generation;
 * status tracks background job; downloadUrl is set when ready.
 */
export const gstReturnFiles = pgTable(
  'gst_return_files',
  {
    id: text('id').primaryKey(),
    period: text('period').notNull(), // e.g. "2026-04"
    kind: gstReturnKind('kind').notNull(),
    status: gstReturnStatus('status').notNull().default('pending'),
    /** Private storage key of the file; read through a signed link, never a public URL. */
    fileKey: text('file_key'),
    generatedAt: timestamp('generated_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => ({
    // One file per return per month: generating again replaces it.
    periodKindUq: uniqueIndex('gst_return_files_period_kind_uq').on(t.period, t.kind),
    readyHasFile: check('gst_return_files_ready_has_file', sql`${t.status} <> 'ready' OR ${t.fileKey} IS NOT NULL`),
  }),
);

/**
 * Post-payout recoveries: refunds issued after the payout that covered the order has settled.
 * A planned row debits the amount from the store's next payout cycle.
 */
export const postPayoutRecoveries = pgTable(
  'post_payout_recoveries',
  {
    id: text('id').primaryKey(),
    refundId: text('refund_id').notNull().references(() => refunds.id),
    orderId: text('order_id').notNull().references(() => orders.id),
    storeId: text('store_id').notNull().references(() => retailerStores.id),
    payoutCycleId: text('payout_cycle_id').references(() => payouts.id),
    refundedPaise: integer('refunded_paise').notNull(),
    plannedDebitPaise: integer('planned_debit_paise').notNull(),
    status: postPayoutRecoveryStatus('status').notNull().default('planned'),
    reason: text('reason'),
    scheduledFor: timestamp('scheduled_for', { withTimezone: true, mode: 'date' }).notNull(),
    settledAt: timestamp('settled_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => ({
    refundUniq: uniqueIndex('post_payout_recoveries_refund_uniq').on(t.refundId),
    storeStatusIdx: index('post_payout_recoveries_store_status_idx').on(t.storeId, t.status),
  }),
);

/**
 * Off-cycle payout requests. Retailer asks to pull settled balance early; admin approves/rejects.
 */
export const earlyDisbursementRequests = pgTable(
  'early_disbursement_requests',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id')
      .notNull()
      .references(() => retailerStores.id),
    amountPaise: integer('amount_paise').notNull(),
    reason: text('reason').notNull(),
    status: earlyDisbursementStatus('status').notNull().default('pending'),
    requestedAt: timestamp('requested_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'date' }),
    decidedByAccountId: text('decided_by_account_id'),
    decisionNote: text('decision_note'),
    // The payout this request produced. One request, one payout.
    payoutId: text('payout_id').references(() => payouts.id),
  },
  (t) => ({
    amountPositive: check('early_disbursement_amount_positive', sql`${t.amountPaise} > 0`),
    payoutUniq: uniqueIndex('early_disbursement_payout_uniq')
      .on(t.payoutId)
      .where(sql`${t.payoutId} IS NOT NULL`),
    oneOpenPerStore: uniqueIndex('early_disbursement_one_open_per_store')
      .on(t.storeId)
      .where(sql`${t.status} IN ('pending', 'approved')`),
    storeStatusIdx: index('early_disbursement_requests_store_status_idx').on(t.storeId, t.status),
  }),
);

// ===== Relations =====

export const earlyDisbursementRequestsRelations = relations(earlyDisbursementRequests, ({ one }) => ({
  store: one(retailerStores, {
    fields: [earlyDisbursementRequests.storeId],
    references: [retailerStores.id],
  }),
}));

export const postPayoutRecoveriesRelations = relations(postPayoutRecoveries, ({ one }) => ({
  store: one(retailerStores, {
    fields: [postPayoutRecoveries.storeId],
    references: [retailerStores.id],
  }),
  refund: one(refunds, {
    fields: [postPayoutRecoveries.refundId],
    references: [refunds.id],
  }),
  order: one(orders, {
    fields: [postPayoutRecoveries.orderId],
    references: [orders.id],
  }),
  payoutCycle: one(payouts, {
    fields: [postPayoutRecoveries.payoutCycleId],
    references: [payouts.id],
  }),
}));

export const invoicesRelations = relations(invoices, ({ one, many }) => ({
  order: one(orders, { fields: [invoices.orderId], references: [orders.id] }),
  store: one(retailerStores, { fields: [invoices.storeId], references: [retailerStores.id] }),
  creditNotes: many(creditNotes),
}));

export const creditNotesRelations = relations(creditNotes, ({ one }) => ({
  parentInvoice: one(invoices, {
    fields: [creditNotes.parentInvoiceId],
    references: [invoices.id],
  }),
  refund: one(refunds, {
    fields: [creditNotes.refundId],
    references: [refunds.id],
  }),
}));

export const payoutsRelations = relations(payouts, ({ one, many }) => ({
  store: one(retailerStores, {
    fields: [payouts.storeId],
    references: [retailerStores.id],
  }),
  bankAccount: one(bankAccounts, {
    fields: [payouts.bankAccountId],
    references: [bankAccounts.id],
  }),
  holds: many(payoutHolds),
  adjustments: many(payoutAdjustments),
  transitions: many(payoutTransitions),
}));

/**
 * §18 — Append-only audit row per payout state change. Mirrors orderTransitions.
 */
export const payoutTransitions = pgTable(
  'payout_transitions',
  {
    id: text('id').primaryKey(),
    payoutId: text('payout_id')
      .notNull()
      .references(() => payouts.id),
    fromStatus: payoutStatus('from_status'),
    toStatus: payoutStatus('to_status').notNull(),
    actorType: text('actor_type').notNull(), // admin | system
    actorId: text('actor_id').notNull(),
    reason: text('reason'),
    at: timestamp('at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => ({
    payoutAtIdx: index('payout_transitions_payout_at_idx').on(t.payoutId, t.at),
  }),
);

/**
 * §18 — Hold tied to an open dispute. Auto-released when dispute resolves (helper exists; manual
 * for MVP). When `payoutId` is set, the amount is bound to that cycle and rolled into payouts.disputeHoldPaise.
 */
export const payoutHolds = pgTable(
  'payout_holds',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id')
      .notNull()
      .references(() => retailerStores.id),
    disputeId: text('dispute_id').notNull(),
    payoutId: text('payout_id').references(() => payouts.id),
    amountPaise: bigint('amount_paise', { mode: 'bigint' }).notNull(),
    reason: text('reason').notNull(),
    status: payoutHoldStatus('status').notNull().default('active'),
    createdByAdminId: text('created_by_admin_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    releasedAt: timestamp('released_at', { withTimezone: true, mode: 'date' }),
    releasedReason: text('released_reason'),
    releasedByAdminId: text('released_by_admin_id'),
  },
  (t) => ({
    amountPositive: check('payout_holds_amount_positive', sql`${t.amountPaise} > 0`),
    storeStatusIdx: index('payout_holds_store_status_idx').on(t.storeId, t.status),
    disputeIdx: index('payout_holds_dispute_idx').on(t.disputeId),
  }),
);

export const payoutHoldsRelations = relations(payoutHolds, ({ one }) => ({
  store: one(retailerStores, { fields: [payoutHolds.storeId], references: [retailerStores.id] }),
  payout: one(payouts, { fields: [payoutHolds.payoutId], references: [payouts.id] }),
}));

/**
 * §18 — Free-form debit/credit adjustments applied by ops to a store's next or specific cycle.
 * `payoutId` null = will be picked up by the next runCycle.
 */
export const payoutAdjustments = pgTable(
  'payout_adjustments',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id')
      .notNull()
      .references(() => retailerStores.id),
    payoutId: text('payout_id').references(() => payouts.id),
    direction: payoutAdjustmentDirection('direction').notNull(),
    kind: payoutAdjustmentKind('kind').notNull().default('manual'),
    amountPaise: bigint('amount_paise', { mode: 'bigint' }).notNull(),
    reason: text('reason').notNull(),
    sourceIssueId: text('source_issue_id'),
    createdByAdminId: text('created_by_admin_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => ({
    amountPositive: check('payout_adjustments_amount_positive', sql`${t.amountPaise} > 0`),
    storePayoutIdx: index('payout_adjustments_store_payout_idx').on(t.storeId, t.payoutId),
    kindIdx: index('payout_adjustments_kind_idx').on(t.kind),
  }),
);

export const payoutAdjustmentsRelations = relations(payoutAdjustments, ({ one }) => ({
  store: one(retailerStores, { fields: [payoutAdjustments.storeId], references: [retailerStores.id] }),
  payout: one(payouts, { fields: [payoutAdjustments.payoutId], references: [payouts.id] }),
}));

export const payoutTransitionsRelations = relations(payoutTransitions, ({ one }) => ({
  payout: one(payouts, { fields: [payoutTransitions.payoutId], references: [payouts.id] }),
}));

/**
 * §18 — Monthly billing statement per (store, period). One row per store per YYYY-MM, summarising
 * commission + GST on commission + add-on fees + TCS + dispute liabilities + adjustments → net payout.
 */
export const billingStatements = pgTable(
  'billing_statements',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id')
      .notNull()
      .references(() => retailerStores.id),
    legalEntityId: text('legal_entity_id').notNull(),
    period: text('period').notNull(), // YYYY-MM
    commissionPaise: bigint('commission_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    commissionTaxPaise: bigint('commission_tax_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    addOnFeesPaise: bigint('add_on_fees_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    tcsPaise: bigint('tcs_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    disputeLiabilitiesPaise: bigint('dispute_liabilities_paise', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    adjustmentsPaise: bigint('adjustments_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    netPayoutPaise: bigint('net_payout_paise', { mode: 'bigint' }).notNull().default(sql`0`),
    pdfUrl: text('pdf_url'),
    /** The netted statement as it stood when the month was closed (`RetailerStatement`). */
    statement: jsonb('statement'),
    closingPaise: bigint('closing_paise', { mode: 'bigint' }),
    /** Private object key of the PDF. `pdf_url` holds only statements rendered before 0141. */
    pdfKey: text('pdf_key'),
    status: billingStatementStatus('status').notNull().default('open'),
    closedAt: timestamp('closed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => ({
    storePeriodUnique: uniqueIndex('billing_statements_store_period_unique').on(t.storeId, t.period),
  }),
);

export const billingStatementsRelations = relations(billingStatements, ({ one }) => ({
  store: one(retailerStores, { fields: [billingStatements.storeId], references: [retailerStores.id] }),
}));
