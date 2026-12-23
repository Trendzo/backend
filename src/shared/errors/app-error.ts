/**
 * Stable error codes used in the API envelope. Matches the table in PRODUCT_SPEC §Error Codes
 * and BACKEND_SPEC §11.
 */
export const ErrorCode = {
  // Auth
  Unauthorized: 'unauthorized',
  Forbidden: 'forbidden',
  NotFound: 'not_found',
  InvalidCredentials: 'invalid_credentials',
  EmailAlreadyTaken: 'email_already_taken',
  // Signup collision that names exactly which identifier(s) are taken. `details`
  // carries { emailTaken, phoneTaken, accountEmailTaken, accountPhoneTaken,
  // accountExists } so the UI can say precisely which field, and offer the right
  // login method(s) when an existing account owns them.
  SignupIdentifierTaken: 'signup_identifier_taken',

  // Validation
  ValidationError: 'validation_error',
  RateLimited: 'rate_limited',
  InternalError: 'internal_error',

  // Onboarding
  KycInvalid: 'kyc_invalid',
  RetailerNotApproved: 'retailer_not_approved',
  StoreNotActive: 'store_not_active',
  StoreAlreadyExists: 'store_already_exists',
  NotOwner: 'not_owner',
  InvalidState: 'invalid_state',
  SkuTaken: 'sku_taken',

  // Retailer tiers: guest -> unverified -> verified. The app opens its upgrade sheet on these.
  SignupRequired: 'signup_required', //                 a guest touched something that needs an account
  VerificationRequired: 'verification_required', //     an unverified store touched something that needs KYC approval
  AllowanceLimitReached: 'allowance_limit_reached', //  product cap of the caller's tier
  AllowanceAiLimitReached: 'allowance_ai_limit_reached',
  GuestModeDisabled: 'guest_mode_disabled',
  SignupDisabled: 'signup_disabled',
  GuestBusy: 'guest_busy',
  GuestClaimBlocked: 'guest_claim_blocked',
  SessionRevoked: 'session_revoked', //                 device session ended (details.reason)
  SessionNotFound: 'session_not_found',
  VerificationLocked: 'verification_locked', //         cycle is not editable in its current state
  VerificationIncomplete: 'verification_incomplete', // submit with required items missing

  // Catalog publish gates
  CannotPublishIncomplete: 'cannot_publish_incomplete',

  // Domain
  OutOfStock: 'out_of_stock',
  VariantBilled: 'variant_billed',
  DuplicateBill: 'duplicate_bill',
  DuplicateSupplier: 'duplicate_supplier',
  StorePaused: 'store_paused',
  PaymentFailed: 'payment_failed',

  // Promotion
  CouponInvalid: 'coupon_invalid',
  CouponExpired: 'coupon_expired',
  CouponExhausted: 'coupon_exhausted',
  CouponNotEligible: 'coupon_not_eligible',
  CouponMinOrderNotMet: 'coupon_min_order_not_met',
  CouponAlreadyUsed: 'coupon_already_used',
  CouponClubbingBlocked: 'coupon_clubbing_blocked',
  VoucherAlreadyRedeemed: 'voucher_already_redeemed',

  // Wallet / Loyalty
  InsufficientWalletBalance: 'insufficient_wallet_balance',
  InsufficientPoints: 'insufficient_points',
  BelowMinimum: 'below_minimum',
  ExceedsBalance: 'exceeds_balance',
  ExceedsCap: 'exceeds_cap',

  // Gift cards
  GiftCardInvalid: 'gift_card_invalid',
  GiftCardExpired: 'gift_card_expired',
  GiftCardAlreadyRedeemed: 'gift_card_already_redeemed',

  // Referrals
  ReferralCodeInvalid: 'referral_code_invalid',
  ReferralSelf: 'referral_self',
  ReferralAlreadyUsed: 'referral_already_used',

  // POS counter returns
  /** A POS return/exchange line would take cumulative returned qty above what was sold. */
  PosReturnQtyExceeded: 'pos_return_qty_exceeded',
  /** The store's business day is closed: a manager must reopen it before another sale, return or void. */
  PosDayClosed: 'pos_day_closed',
  /** A void is for the session the sale was rung in; after that the sale is taken back by a return. */
  PosVoidWindow: 'pos_void_window',
  /** A refund must go back by the method the customer paid with, unless a manager chooses another. */
  PosRefundMethod: 'pos_refund_method',
  /** A cash refund larger than the cash in the drawer, unless a manager makes it. */
  PosDrawerShort: 'pos_drawer_short',

  // Idempotency
  AlreadyClaimed: 'already_claimed',
  AlreadySpun: 'already_spun',
  AlreadyEntered: 'already_entered',
  IdempotencyConflict: 'idempotency_conflict',

  // Orders
  OrderNotFound: 'order_not_found',
  OrderTransitionInvalid: 'order_transition_invalid',
  OrderStockUnavailable: 'order_stock_unavailable',
  OrderPriceChanged: 'order_price_changed',
  OrderStoreUnavailable: 'order_store_unavailable',
  OrderRetryBudgetExhausted: 'order_retry_budget_exhausted',
  OrderCancellationNotAllowed: 'order_cancellation_not_allowed',
  InvalidPickupCode: 'invalid_pickup_code',
  PickupCodeNotApplicable: 'pickup_code_not_applicable',

  // Door visit (Try-and-Buy)
  DoorVisitInvalidItem: 'door_visit_invalid_item',
  DoorVisitMustChooseAllItems: 'door_visit_must_choose_all_items',
  DoorVisitExtensionExhausted: 'door_visit_extension_exhausted',
  DoorVisitRefuseRequiresEvidence: 'door_visit_refuse_requires_evidence',
  // Customer-driven door flow.
  DoorWindowExpired: 'door_window_expired',
  DoorVisitReturnUnresolved: 'door_visit_return_unresolved',
  DoorItemNotReturnRequested: 'door_item_not_return_requested',

  // Returns
  ReturnNotFound: 'return_not_found',
  ReturnWindowExpired: 'return_window_expired',
  ReturnInvalidState: 'return_invalid_state',
  ReturnAlreadyDecided: 'return_already_decided',
  /** An open return already exists for this order item (or one was opened concurrently). */
  ReturnAlreadyOpen: 'return_already_open',
  PickupCodeLocked: 'pickup_code_locked',
  PickupOutsideSlot: 'pickup_outside_slot',

  // Refunds
  RefundNotFound: 'refund_not_found',
  DisbursementNotFound: 'disbursement_not_found',
  DisbursementAlreadyTerminal: 'disbursement_already_terminal',

  // COD collection at delivery: the cash handed over must match what was due
  CodCollectionInvalid: 'cod_collection_invalid',
  CodShortfallReasonRequired: 'cod_shortfall_reason_required',

  // Maker-checker: a money action above its threshold needs a second admin's approval
  ApprovalRequired: 'approval_required',

  // Held items
  HeldItemNotFound: 'held_item_not_found',
  HeldItemNotHolding: 'held_item_not_holding',
  HeldExtensionAlreadyUsed: 'held_extension_already_used',

  // Disputes
  DisputeNotFound: 'dispute_not_found',
  DisputeInvalidState: 'dispute_invalid_state',
  DisputeAlreadyDecided: 'dispute_already_decided',

  // §20 Consumer Management
  ConsumerBanned: 'consumer_banned',
  ConsumerSuspended: 'consumer_suspended',
  ConsumerClosed: 'consumer_closed',
  DriverSuspended: 'driver_suspended',
  DriverInactive: 'driver_inactive',

  // Consumer profile — OTP-only signups have no name/email until they complete
  // their profile; order placement requires both (order snapshots are NOT NULL).
  ProfileIncomplete: 'profile_incomplete',
} as const;

export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * Domain error. Throw this from handlers; the error middleware translates it into the
 * `{ success: false, error: { code, message } }` envelope.
 */
export class AppError extends Error {
  constructor(
    public readonly httpStatus: number,
    public readonly code: ErrorCodeValue,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }

  static unauthorized(message = 'Unauthorized'): AppError {
    return new AppError(401, ErrorCode.Unauthorized, message);
  }
  static forbidden(message = 'Forbidden'): AppError {
    return new AppError(403, ErrorCode.Forbidden, message);
  }
  static notFound(message = 'Not found'): AppError {
    return new AppError(404, ErrorCode.NotFound, message);
  }
  static validation(message: string, details?: unknown): AppError {
    return new AppError(422, ErrorCode.ValidationError, message, details);
  }
  static conflict(code: ErrorCodeValue, message: string): AppError {
    return new AppError(409, code, message);
  }
  static internal(message = 'Internal server error'): AppError {
    return new AppError(500, ErrorCode.InternalError, message);
  }
}
