import { pgEnum } from 'drizzle-orm/pg-core';

/**
 * All Postgres enum types live here. Drizzle creates them ahead of any table that uses them.
 * Order matters only for migration generation (drizzle-kit handles this for us).
 */

// ===== Identity =====
export const consumerStatus = pgEnum('consumer_status', ['active', 'suspended', 'closed']);
export const retailerAccountStatus = pgEnum('retailer_account_status', [
  'active', // a real, signed-up retailer. Whether the store may sell is stores.verified_at
  'terminated', // account permanently dead (rejection, admin termination, staff revoke)
  'closed', // owner-requested closure, admin-approved. REVERSIBLE: records kept, store
  // suspended; the owner/manager can submit a reopen request.
  'guest', // owner of a guest workspace (try-before-signup): device credential only, no identity
]);
export const retailerSubRole = pgEnum('retailer_sub_role', [
  'owner',
  'manager',
  'staff',
  'delivery_agent',
]);
export const adminAccountStatus = pgEnum('admin_account_status', ['active', 'revoked']);
export const adminSubRole = pgEnum('admin_sub_role', ['super_admin', 'ops_admin', 'support']);
// Driver COD cash accounting (append-only ledger + deposit workflow).
export const driverCashEntryKind = pgEnum('driver_cash_entry_kind', [
  'collected',
  'deposited',
  // Subtractive: the driver handed cash back to a consumer at a reverse pickup, so both
  // his cash-in-hand and his liability to the platform fall.
  'refund_paid',
  // Informational, never counted in what the driver owes: a COD delivery collected less than was
  // due. The gap is flagged for ops to chase; the 'collected' row carries the cash actually taken.
  'shortfall',
  // The platform repaid the driver cash he paid out of pocket (his balance was negative). It
  // brings a negative balance back toward zero; it can never take it above zero.
  'reimbursement',
]);
export const driverCashDepositStatus = pgEnum('driver_cash_deposit_status', [
  'pending',
  'confirmed',
  'rejected',
]);

// Reverse pickup task lifecycle: pending (broadcast pool) → assigned → collected
// → delivered_to_store; cancelled by admin. 'pending' + unassigned = claimable.
export const reversePickupStatus = pgEnum('reverse_pickup_status', [
  'pending',
  'assigned',
  'collected',
  'delivered_to_store',
  'cancelled',
]);

export const deliveryAgentStatus = pgEnum('delivery_agent_status', [
  'active',
  'inactive',
  'suspended', // admin-set; only 'active' can authenticate/receive dispatch
]);

// Used in transitions, audit fields, anywhere actor identity is polymorphic
export const actorType = pgEnum('actor_type', [
  'consumer',
  'retailer',
  'admin',
  'delivery_agent',
  'system',
]);

// ===== Phase 1: Identity & Access =====
export const staffInviteStatus = pgEnum('staff_invite_status', [
  'pending',
  'accepted',
  'expired',
  'revoked',
]);
export const subRoleScope = pgEnum('sub_role_scope', ['admin', 'retailer']);

// ===== Phase 3: KYC & Compliance =====
export const kycReverificationStatus = pgEnum('kyc_reverification_status', [
  'pending',
  'submitted',
  'approved',
  'rejected',
  'overdue',
  'changes_requested', // admin asked for corrections; only the flagged items are editable
]);
// initial = first verification of a store (unlocks selling); renewal = periodic re-check.
export const kycCycleKind = pgEnum('kyc_cycle_kind', ['initial', 'renewal']);
export const kycDocumentStatus = pgEnum('kyc_document_status', [
  'missing',
  'pending_review',
  'verified',
  'rejected',
]);
export const changeRequestStatus = pgEnum('change_request_status', [
  'pending',
  'under_review',
  'approved',
  'rejected',
]);
export const changeRequestField = pgEnum('change_request_field', [
  'legal_name',
  'address',
  'bank_account',
  'gstin',
  // Retailer-raised request to switch on the offline POS / counter-billing surface.
  // Approving the change request flips retailer_stores.pos_billing_enabled to true.
  'pos_billing_activation',
  // Owner/manager-raised business-account lifecycle requests (action requests, no
  // requestedValue). Approving 'account_deletion' suspends the store + closes all
  // store accounts (reversibly); 'account_reopen' restores them to active.
  'account_deletion',
  'account_reopen',
]);
export const dataExportStatus = pgEnum('data_export_status', [
  'pending',
  'building',
  'ready',
  'expired',
  'failed',
]);
export const accountDeletionStatus = pgEnum('account_deletion_status', [
  'pending',
  'in_progress',
  'completed',
  'cancelled',
]);
export const enforcementStep = pgEnum('enforcement_step', [
  'warning_1',
  'warning_2',
  'warning_3',
  'suspension',
  'termination',
  'lifted',
]);
export const enforcementBreachKind = pgEnum('enforcement_breach_kind', [
  'acceptance_rate',
  'fulfilment_sla',
  'dispute_rate',
  'return_rate',
  'kyc_overdue',
  'policy_violation',
]);

// ===== Phase 4: Store Operations =====
export const notificationKind = pgEnum('notification_kind', [
  'order',
  'refund',
  'payout',
  'kyc',
  'system',
  'issue',
  'compliance',
  'promotion',
]);
export const notificationChannel = pgEnum('notification_channel', [
  'inbox',
  'push',
  'email',
  'sms',
]);

// ===== Phase 5: Catalog Moderation =====
export const moderationFlagSource = pgEnum('moderation_flag_source', [
  'automation',
  'user_report',
  'admin_review',
]);
export const moderationFlagStatus = pgEnum('moderation_flag_status', [
  'open',
  'under_appeal',
  'resolved_taken_down',
  'resolved_restored',
  'resolved_dismissed',
]);

// ===== Phase 6: Inventory =====
export const inventoryAdjustmentReason = pgEnum('inventory_adjustment_reason', [
  'manual_edit',
  'csv_import',
  'order_reservation',
  'order_confirmation',
  'order_cancellation',
  'return_restock',
  'damage_writeoff',
  'audit_correction',
  // ===== Offline POS (counter sales) =====
  'pos_sale', // stock sold over the counter
  'pos_return_restock', // returned counter item put back on the shelf
  'pos_void_restock', // a completed sale voided same-day; stock restored
  'opening_balance', // where a variant's ledger starts
  'purchase_receipt', // stock bought in on a supplier bill
  'purchase_return', // stock sent back to a supplier
]);

// ===== Store =====
export const retailerStoreStatus = pgEnum('retailer_store_status', [
  'onboarding',
  'active',
  'paused',
  'suspended',
  'terminated',
]);
export const pauseVisibility = pgEnum('pause_visibility', ['visible', 'hidden']);

// ===== Catalog =====
export const gender = pgEnum('gender', ['her', 'him', 'unisex']);
// How the retailer structures a listing's variants:
//   single     — one system-created default variant (default group only)
//   color_size — system parent-child flow: color groups, size variants
//   custom     — retailer-defined attribute template (flat axes, default group)
export const variantMode = pgEnum('variant_mode', ['single', 'color_size', 'custom']);
export const listingPolicy = pgEnum('listing_policy', ['return', 'replace', 'final_sale']);
export const listingStatus = pgEnum('listing_status', ['draft', 'active', 'retired', 'taken_down']);
export const aiCatalogMode = pgEnum('ai_catalog_mode', ['without_model', 'with_model']);
export const aiCatalogStatus = pgEnum('ai_catalog_status', [
  'submitted',
  'processing',
  'ready_for_review',
  'accepted',
  'rejected',
  'regenerating',
  'failed',
]);
// Bulk-mockup queue job lifecycle (beta). queued → processing → ready | failed;
// cancelled (only from queued) and dismissed (user-cleared) are terminal.
export const bulkMockupStatus = pgEnum('bulk_mockup_status', [
  'queued',
  'processing',
  'ready',
  'failed',
  'cancelled',
  'dismissed',
]);
export const collectionKind = pgEnum('collection_kind', [
  'outfit', // curated multi-listing look (frontend's "GET THE LOOK" bundles)
  'occasion', // contextual grouping ("Brunch", "Party", "Beach")
  'drop', // time-bound launch
  'edit', // editorial selection
  'trend', // trending grouping
  'brand', // brand spotlight — auto-resolves to that brand's active listings
]);
export const collectionStatus = pgEnum('collection_status', ['draft', 'active', 'archived']);

// ===== Orders =====
export const deliveryMethod = pgEnum('delivery_method', [
  'express',
  'standard',
  'pickup',
  'try_and_buy',
  // Driver leg type for driver_earnings only — orders never carry this value
  // (reverse pickups are a task table, not an order delivery method).
  'reverse_pickup',
]);
export const paymentMethod = pgEnum('payment_method', [
  'upi',
  'card',
  'cod',
  'wallet',
  'gift_card',
]);
export const orderStatus = pgEnum('order_status', [
  'pending',
  'confirmed',
  'routing',
  'accepted',
  'packed',
  'picked_up',
  'out_for_delivery',
  'at_door',
  'undelivered',
  'returning_to_store',
  'returned_to_store',
  'delivered',
  'cancelled',
  'payment_failed',
  'closed',
]);
export const orderGroupStatus = pgEnum('order_group_status', [
  'in_flight',
  'partially_delivered',
  'all_delivered',
  'partially_cancelled',
  'all_cancelled',
]);
export const orderItemOutcome = pgEnum('order_item_outcome', [
  'pending_delivery',
  'delivered_kept',
  'at_door_kept',
  'at_door_returned',
  'at_door_refused',
  'at_door_return_rejected', // customer tried to return wrong/defective item; agent rejected → customer keeps it, no refund

  'at_store_pending_verification',
  'store_accepted_return',
  'store_rejected_held',
  'held_collected_at_counter',
  'held_redelivered',
  'held_abandoned',
  'held_window_expired',
  'dispute_open',
  'dispute_resolved_refund',
  'dispute_resolved_fresh_delivery',
  'dispute_resolved_pickup',
  'dispute_resolved_no_refund',
  'cancelled',
]);
// Customer-driven Try-and-Buy door staging (in-flight, per order item). These record the
// live keep/return decision DURING the try-on window; the final `order_item_outcome` above
// is still written only when the door visit closes.
export const doorCustomerChoice = pgEnum('door_customer_choice', ['keep', 'return']);
export const doorAgentDecision = pgEnum('door_agent_decision', ['accept_return', 'reject_return']);
export const taxSplitKind = pgEnum('tax_split_kind', ['intra_state', 'inter_state']);
// Who bears the GST on a platform-funded discount (one global switch, snapshotted per order).
export const couponGstMode = pgEnum('coupon_gst_mode', ['customer', 'platform']);
export const paymentStatus = pgEnum('payment_status', [
  'pending',
  'succeeded',
  'failed',
  'superseded',
]);
export const deliveryAttemptOutcome = pgEnum('delivery_attempt_outcome', [
  'delivered',
  'undelivered',
  'returning_to_store',
]);

// ===== Returns / Disputes =====
export const returnKind = pgEnum('return_kind', ['door_return', 'standard_return']);
export const returnReasonCategory = pgEnum('return_reason_category', [
  'damaged',
  'wrong_item',
  'not_as_described',
  'doesnt_fit',
  'other',
]);
export const agentDisposition = pgEnum('agent_disposition', [
  'kept',
  'returned',
  'refused',
  'return_rejected', // agent rejected the customer's return at the door (wrong/defective)
]);
export const storeReturnDecision = pgEnum('store_return_decision', [
  'pending',
  'accepted',
  'rejected', // store rejected on receipt; goods shelved as a held item
  'rejected_at_door', // agent rejected at the door; goods stayed with customer (no held item, no refund)
  // Closed with no goods movement and no refund: the pickup was never collected and the
  // return was abandoned, or it was a duplicate row. Excluded from every 'pending' filter,
  // so it releases the order for auto-close without touching money or stock.
  'withdrawn',
]);
export const heldItemStatus = pgEnum('held_item_status', ['holding', 'expired', 'resolved']);
export const heldItemDisposition = pgEnum('held_item_disposition', [
  'returned_to_consumer',
  'redelivered',
  'forfeited_to_store',
  'restocked',
  'written_off',
]);
export const disputeStatus = pgEnum('dispute_status', [
  'open',
  'requested_evidence',
  'decided',
  'escalated',
]);
export const disputeDecision = pgEnum('dispute_decision', [
  'refund',
  'fresh_delivery',
  'pickup',
  'no_refund',
  'split',
]);

// ===== Refunds =====
export const refundStatus = pgEnum('refund_status', [
  'pending',
  'processing',
  'succeeded',
  'partially_disbursed',
  'failed',
]);
export const refundDisbursementDestination = pgEnum('refund_disbursement_destination', [
  'original_tender',
  'wallet',
  // Physically handed to the consumer — the only honest rail for a COD refund, since
  // there is no gateway payment to reverse. Settled by a refund_cash_handovers row.
  'cash',
  // No automatic rail exists (e.g. admin force-cancel after a COD delivery). Parks
  // 'pending' on the admin payout desk; never auto-completes.
  'manual_payout',
]);
export const refundDisbursementStatus = pgEnum('refund_disbursement_status', [
  'pending',
  'succeeded',
  'failed',
  // Claimed for a gateway call, or accepted by the gateway and not yet final. Appended (not in
  // lifecycle order) because ALTER TYPE ... ADD VALUE can only append, and schema-parity compares order.
  'processing',
]);
/** Who physically handed the cash for a `cash` disbursement. */
export const refundCashChannel = pgEnum('refund_cash_channel', [
  'driver_reverse_pickup',
  'store_counter',
]);

// ===== Orphaned gateway captures =====
/** Why a captured payment had no order to attach to. */
export const gatewayCaptureOrphanReason = pgEnum('gateway_capture_orphan_reason', [
  'already_paid',
  'order_not_awaiting_payment',
  'duplicate_capture',
  'superseded_attempt',
  'order_terminal',
  // Captured, but not for the amount/currency the gateway order was minted for.
  'amount_mismatch',
  // Captured against a gateway order none of our payment rows carry.
  'unknown_gateway_order',
]);
export const gatewayCaptureOrphanStatus = pgEnum('gateway_capture_orphan_status', [
  'open',
  'refund_initiated',
  'refunded',
  'refund_failed',
  'resolved_manually',
]);

// ===== Money =====
export const walletTransactionKind = pgEnum('wallet_transaction_kind', [
  'top_up',
  'debit',
  'refund_credit',
  'gift_card_credit',
  'adjustment',
]);
export const loyaltyTransactionKind = pgEnum('loyalty_transaction_kind', [
  'earn',
  'redeem',
  'refund_credit',
  'adjustment',
  'bonus',
]);
export const invoiceKind = pgEnum('invoice_kind', [
  'tax_invoice',
  'supplementary_invoice',
  'commission_invoice',
  'bill_of_supply',
  'pos_tax_invoice', // offline counter-sale GST invoice (retailer's own GSTIN → walk-in)
]);

// ===== Offline POS (counter sales) =====
export const posSaleStatus = pgEnum('pos_sale_status', [
  'held', // parked bill; no stock movement yet
  'completed', // settled; stock decremented, invoice issued
  'voided', // completed sale reversed same-day
]);
export const posTenderMethod = pgEnum('pos_tender_method', ['cash', 'card', 'upi']);
export const posDaySessionStatus = pgEnum('pos_day_session_status', ['open', 'closed']);
export const posPricingMode = pgEnum('pos_pricing_mode', ['tax_inclusive', 'tax_exclusive']);
/**
 * Store's GST registration scheme. `regular` dealers charge GST and issue a Tax Invoice;
 * `composition` dealers cannot charge GST and must issue a Bill of Supply (no tax lines).
 */
export const gstScheme = pgEnum('gst_scheme', ['regular', 'composition']);
export const invoiceStatus = pgEnum('invoice_status', ['draft', 'issued', 'credited']);
export const payoutStatus = pgEnum('payout_status', [
  'pending',
  'processing',
  'completed',
  'failed',
  // A failed payout that has been retried: the retry row carries the money now, the
  // original is terminal so it can never be retried a second time.
  'superseded',
  // A pending payout voided before any transfer. Its orders, holds and adjustments return.
  'cancelled',
]);

// ===== Promotions =====
export const promotionMechanism = pgEnum('promotion_mechanism', ['offer', 'coupon', 'voucher']);
export const promotionDiscountType = pgEnum('promotion_discount_type', [
  'flat_amount',
  'percent',
  'percent_upto',
  'bogo',
  'bxgy',
  'bundle',
  'tiered_cart',
  'free_shipping',
]);
export const promotionStatus = pgEnum('promotion_status', [
  'draft',
  'scheduled',
  'active',
  'paused',
  'expired',
  'exhausted',
  'revoked',
]);
export const promotionIssuerType = pgEnum('promotion_issuer_type', [
  'admin',
  'retailer',
  'system',
]);
/**
 * Who bears the cost of a promotion's discount. The retailer is reimbursed for the discounts it
 * did NOT fund (settlement); a retailer-funded discount stays its own cost.
 */
export const promotionFundedBy = pgEnum('promotion_funded_by', ['retailer', 'platform']);
export const promotionAppliedTo = pgEnum('promotion_applied_to', [
  'retailer_promo',
  'platform_promo',
  'coupon',
  'shipping',
  'loyalty',
]);
export const clubbingDefault = pgEnum('clubbing_default', [
  'allowed',
  'disallowed',
  'always_allowed',
]);

// ===== Spin & Win =====
/**
 * A wheel's lifecycle. `active` IS the enable/disable toggle the admin flips — a partial
 * unique index guarantees at most one active wheel, so activating a second one is a
 * constraint violation rather than a silent race between two live wheels.
 */
export const spinWheelStatus = pgEnum('spin_wheel_status', [
  'draft',
  'active',
  'paused',
  'archived',
]);
/**
 * What a slice pays out. `promotion` issues a single-use voucher against an existing
 * promotion — so every eligibility rule (min order value, first-order-only, per-consumer
 * limit, tier, store scope, expiry) is the promotion's, not a second rules engine here.
 */
export const spinRewardKind = pgEnum('spin_reward_kind', ['promotion', 'points', 'none']);
/**
 * A single spin's life. A guest's win parks at `pending_claim` until they sign in;
 * `no_prize` is terminal for a "better luck next time" slice.
 */
export const spinPlayStatus = pgEnum('spin_play_status', [
  'pending_claim',
  'claimed',
  'no_prize',
  'expired',
]);

// ===== §14 Wallet Payouts =====
export const walletPayoutStatus = pgEnum('wallet_payout_status', [
  'pending_claim',
  'awaiting_bank',
  'paid',
  'escheated',
  'failed',
]);

// ===== §17 GST Returns =====
export const gstReturnKind = pgEnum('gst_return_kind', ['gstr1', 'gstr3b', 'tcs_reconciliation']);
export const gstReturnStatus = pgEnum('gst_return_status', [
  'pending',
  'generating',
  'ready',
  'failed',
]);

// ===== §16/§18 Post-Payout Recovery =====
export const postPayoutRecoveryStatus = pgEnum('post_payout_recovery_status', [
  'planned',
  'debited',
  'failed',
  'cancelled',
]);

// ===== §18 Settlement =====
export const earlyDisbursementStatus = pgEnum('early_disbursement_status', [
  'pending',
  'approved',
  'rejected',
  // The approved request has produced its payout. Terminal: one request, one payout.
  'executed',
]);

export const payoutHoldStatus = pgEnum('payout_hold_status', ['active', 'released']);
export const payoutAdjustmentDirection = pgEnum('payout_adjustment_direction', ['debit', 'credit']);
export const payoutAdjustmentKind = pgEnum('payout_adjustment_kind', [
  'manual',
  'dispute_liability',
  // A cycle whose deductions exceeded what the store earned: the shortfall is a debit
  // on the store's next payout, never a lost cycle.
  'carry_forward',
]);
export const billingStatementStatus = pgEnum('billing_statement_status', [
  'open',
  'closing',
  'closed',
]);

// ===== Support =====
export const supportTicketStatus = pgEnum('support_ticket_status', [
  'open',
  'in_progress',
  'resolved',
  'closed',
]);
export const supportSenderType = pgEnum('support_sender_type', [
  'consumer',
  'retailer',
  'admin',
  'system',
]);

// ===== §19 Customer Issues =====
export const issueKind = pgEnum('issue_kind', ['query', 'complaint', 'dispute']);
export const awaitingParty = pgEnum('awaiting_party', [
  'admin',
  'retailer',
  'consumer',
  'none',
]);

// ===== §20 Consumer Management — bans + community + moderation =====
export const consumerBanSurface = pgEnum('consumer_ban_surface', [
  'posts',
  'reviews',
  'rewards',
  'reels',
]);
export const communityPostStatus = pgEnum('community_post_status', [
  'active',
  'taken_down',
  'hidden_pending_review',
]);
export const moodboardStatus = pgEnum('moodboard_status', ['active', 'taken_down']);
export const productReviewStatus = pgEnum('product_review_status', [
  'active',
  'taken_down',
  'hidden_pending_review',
]);
export const moderationTargetType = pgEnum('moderation_target_type', [
  'community_post',
  'product_review',
  'reel',
  'reel_comment',
  'post_comment',
]);
export const moderationReportSource = pgEnum('moderation_report_source', [
  'auto',
  'user',
]);
export const moderationReportStatus = pgEnum('moderation_report_status', [
  'pending',
  'actioned',
  'dismissed',
]);
export const moderationActionKind = pgEnum('moderation_action_kind', [
  'approve',
  'edit',
  'takedown',
]);

// Reels + community-post comments share the community moderation status shape
// (active / taken_down / hidden_pending_review), kept as per-domain enums to match
// the existing communityPostStatus / productReviewStatus convention.
export const reelStatus = pgEnum('reel_status', [
  'active',
  'taken_down',
  'hidden_pending_review',
]);
export const reelCommentStatus = pgEnum('reel_comment_status', [
  'active',
  'taken_down',
  'hidden_pending_review',
]);
export const postCommentStatus = pgEnum('post_comment_status', [
  'active',
  'taken_down',
  'hidden_pending_review',
]);

// ===== §22 Notifications =====
export const pushSubscriptionPlatform = pgEnum('push_subscription_platform', [
  'web',
  'ios',
  'android',
]);
export const pushAttemptStatus = pgEnum('push_attempt_status', [
  'pending',
  'sent',
  'failed',
  'skipped_disabled',
]);
export const bannerScope = pgEnum('banner_scope', [
  'all_retailers',
  'store',
  'all_admins',
]);
export const bannerSeverity = pgEnum('banner_severity', [
  'info',
  'warning',
  'critical',
]);
export const emailOutboxStatus = pgEnum('email_outbox_status', [
  'pending',
  'sent',
  'failed',
]);

// ===== §15 Payment Capture — reconciliation =====
export const paymentSettlementStatus = pgEnum('payment_settlement_status', [
  'uploaded',     // file just ingested; not yet reconciled
  'reconciled',   // every entry matched a payment cleanly
  'partial',      // some entries unmatched / mismatched; discrepancies pending
  'closed',       // admin marked the cycle finalised after triage
]);

export const paymentSettlementEntryMatchStatus = pgEnum(
  'payment_settlement_entry_match_status',
  [
    'pending',
    'matched',
    'amount_mismatch',
    'missing_in_capture',
    'status_mismatch',
    'duplicate',
    'currency_mismatch',
    'chargeback',
  ],
);

/** What a settlement line is: money in (payment), money back (refund) or money taken (chargeback). */
export const paymentSettlementEntryKind = pgEnum('payment_settlement_entry_kind', [
  'payment',
  'refund',
  'chargeback',
]);

export const paymentReconDiscrepancyKind = pgEnum('payment_recon_discrepancy_kind', [
  'amount_mismatch',
  'missing_in_capture',
  'missing_in_settlement',
  'status_mismatch',
  'duplicate',
  'currency_mismatch',
  'chargeback',
]);

// ===== Home CMS =====
// Which rail a piece of merchandising content belongs to. Deliberately NOT the `gender`
// enum above: that one describes a product ('unisex' = the item suits anyone), this one
// describes an audience ('all' = render it on both the HER and HIM rails). A banner is not
// unisex, it is shown to everyone — different question, different enum.
export const cmsGender = pgEnum('cms_gender', ['her', 'him', 'all']);
export const cmsMediaKind = pgEnum('cms_media_kind', ['image', 'video']);


// Transactional outbox for post-commit money work (shared/jobs/outbox.ts).
export const moneyJobStatus = pgEnum('money_job_status', ['pending', 'running', 'succeeded', 'dead']);

// Maker-checker approvals (shared/approvals). `consumed` = the approved action ran;
// `withdrawn` = superseded by a newer request for the same subject.
export const moneyApprovalStatus = pgEnum('money_approval_status', [
  'pending',
  'approved',
  'rejected',
  'expired',
  'consumed',
  'withdrawn',
]);
