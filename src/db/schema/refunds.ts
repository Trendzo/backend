import { relations, sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import {
  actorType,
  refundDisbursementDestination,
  refundDisbursementStatus,
  refundStatus,
} from './enums.js';
import { orderItems, orders, payments } from './orders.js';
import { refundCashHandovers } from './refund-cash.js';

/**
 * Three-table refund split. Cardinality the spec demands:
 *   refund 1 — N refund_line     (one line per returned order_item)
 *   refund 1 — N refund_disbursement (one per destination tender — wallet, original UPI, etc.)
 *
 * `refund.status` is rolled up from the disbursements: succeeded if all succeed,
 * partially_disbursed if some succeed and some still pending, failed if all final-fail.
 */
export const refunds = pgTable(
  'refunds',
  {
    id: text('id').primaryKey(),
    orderId: text('order_id')
      .notNull()
      .references(() => orders.id),
    totalRefundPaise: integer('total_refund_paise').notNull(),
    status: refundStatus('status').notNull().default('pending'),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => ({
    orderIdx: index('refunds_order_idx').on(t.orderId),
    statusIdx: index('refunds_status_idx').on(t.status),
    amountPositive: check('refunds_amount_positive', sql`${t.totalRefundPaise} > 0`),
  }),
);

/**
 * Per-item allocation. Captures how much of the parent refund pertains to each returned
 * order_item, including the slice of order-level coupon/points that gets clawed back.
 */
export const refundLines = pgTable(
  'refund_lines',
  {
    id: text('id').primaryKey(),
    refundId: text('refund_id')
      .notNull()
      .references(() => refunds.id, { onDelete: 'cascade' }),
    orderItemId: text('order_item_id')
      .notNull()
      .references(() => orderItems.id),
    refundedAmountPaise: integer('refunded_amount_paise').notNull(),
    couponClawbackPaise: integer('coupon_clawback_paise').notNull().default(0),
    pointsClawbackPaise: integer('points_clawback_paise').notNull().default(0),
    taxRefundPaise: integer('tax_refund_paise').notNull().default(0),
  },
  (t) => ({
    refundIdx: index('refund_lines_refund_idx').on(t.refundId),
    orderItemIdx: index('refund_lines_order_item_idx').on(t.orderItemId),
    // An order item may be refunded at most once, globally. Both production writers
    // treat a line as a whole-item refund, and re-refunding after a failure goes
    // through the disbursement retry chain — never a second refund row. This is the
    // hard backstop behind the idempotency check in loadRefundBasis.
    orderItemUniq: uniqueIndex('refund_lines_order_item_uniq').on(t.orderItemId),
  }),
);

/**
 * One row per outbound transfer (wallet credit or gateway refund). Mixed-tender refunds
 * proportionally split across each tender used at checkout. `previousDisbursementId`
 * chains retries on gateway failure, mirroring the payment retry pattern.
 */
export const refundDisbursements = pgTable(
  'refund_disbursements',
  {
    id: text('id').primaryKey(),
    refundId: text('refund_id')
      .notNull()
      .references(() => refunds.id, { onDelete: 'cascade' }),
    destination: refundDisbursementDestination('destination').notNull(),
    sourcePaymentId: text('source_payment_id').references(() => payments.id),
    amountPaise: integer('amount_paise').notNull(),
    status: refundDisbursementStatus('status').notNull().default('pending'),
    gatewayRef: text('gateway_ref'),
    previousDisbursementId: text('previous_disbursement_id'),
    /** The physical cash handover this leg was settled against (`cash` legs only). */
    cashHandoverId: text('cash_handover_id').references(() => refundCashHandovers.id),
    /** Who closed the leg — set by the counter and admin-desk paths, null for automatic ones. */
    settledByActorType: actorType('settled_by_actor_type'),
    settledByActorId: text('settled_by_actor_id'),
    settlementNote: text('settlement_note'),
    initiatedAt: timestamp('initiated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    settledAt: timestamp('settled_at', { withTimezone: true, mode: 'date' }),
    /** When the leg was claimed for a gateway call (status 'processing'); a stale claim is reclaimable. */
    claimedAt: timestamp('claimed_at', { withTimezone: true, mode: 'date' }),
    /** Gateway calls made for this leg. */
    attempts: integer('attempts').notNull().default(0),
    failureCode: text('failure_code'),
    failureMessage: text('failure_message'),
  },
  (t) => ({
    refundStatusIdx: index('refund_disbursements_refund_status_idx').on(t.refundId, t.status),
    previousDisbursementFk: foreignKey({
      columns: [t.previousDisbursementId],
      foreignColumns: [t.id],
      name: 'refund_disbursements_previous_disbursement_id_fk',
    }),
    // Wallet refunds have no source payment; every other rail must name the payment
    // it is refunding — cash and manual payouts always reverse a real COD/prepaid row.
    destinationGuard: check(
      'refund_disbursements_destination_guard',
      sql`(${t.destination} = 'wallet' AND ${t.sourcePaymentId} IS NULL)
        OR (${t.destination} IN ('original_tender','cash','manual_payout') AND ${t.sourcePaymentId} IS NOT NULL)`,
    ),
    /**
     * "Succeeded with nothing behind it" is refused by the database. This is what makes
     * the old COD failure — a refund marked complete with a fabricated ref and no money
     * moved — structurally impossible rather than merely fixed in one code path.
     * Wallet legs are exempt: their proof is the wallet_transactions row.
     */
    settledProofGuard: check(
      'refund_disbursements_settled_proof_guard',
      sql`${t.status} <> 'succeeded'
        OR (${t.settledAt} IS NOT NULL AND (${t.destination} = 'wallet' OR ${t.gatewayRef} IS NOT NULL))`,
    ),
    cashHandoverGuard: check(
      'refund_disbursements_cash_handover_guard',
      sql`${t.cashHandoverId} IS NULL OR ${t.destination} = 'cash'`,
    ),
    payoutDeskIdx: index('refund_disbursements_payout_desk_idx')
      .on(t.destination, t.initiatedAt)
      .where(sql`${t.status} = 'pending'`),
    processingIdx: index('refund_disbursements_processing_idx')
      .on(t.claimedAt)
      .where(sql`${t.status} = 'processing'`),
    amountPositive: check('refund_disbursements_amount_positive', sql`${t.amountPaise} > 0`),
    cashHandoverIdx: index('refund_disbursements_cash_handover_idx')
      .on(t.cashHandoverId)
      .where(sql`${t.cashHandoverId} IS NOT NULL`),
    // Makes the refund.failed webhook's lookup provably single-row, so a replay cannot
    // re-fire admin alerts or stamp over an admin retry that already succeeded.
    gatewayRefUniq: uniqueIndex('refund_disbursements_gateway_ref_uniq')
      .on(t.gatewayRef)
      .where(sql`${t.gatewayRef} IS NOT NULL`),
  }),
);

// ===== Relations =====

export const refundsRelations = relations(refunds, ({ one, many }) => ({
  order: one(orders, { fields: [refunds.orderId], references: [orders.id] }),
  lines: many(refundLines),
  disbursements: many(refundDisbursements),
}));

export const refundLinesRelations = relations(refundLines, ({ one }) => ({
  refund: one(refunds, { fields: [refundLines.refundId], references: [refunds.id] }),
  orderItem: one(orderItems, {
    fields: [refundLines.orderItemId],
    references: [orderItems.id],
  }),
}));

export const refundDisbursementsRelations = relations(refundDisbursements, ({ one }) => ({
  refund: one(refunds, { fields: [refundDisbursements.refundId], references: [refunds.id] }),
  sourcePayment: one(payments, {
    fields: [refundDisbursements.sourcePaymentId],
    references: [payments.id],
  }),
  previousDisbursement: one(refundDisbursements, {
    fields: [refundDisbursements.previousDisbursementId],
    references: [refundDisbursements.id],
    relationName: 'refundRetryChain',
  }),
  cashHandover: one(refundCashHandovers, {
    fields: [refundDisbursements.cashHandoverId],
    references: [refundCashHandovers.id],
  }),
}));
