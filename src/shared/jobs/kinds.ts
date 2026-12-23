/**
 * Every outbox job kind, in one place. A kind names exactly one handler (see `handlers.ts`),
 * and `(kind, subjectId)` is the idempotency key — so the same work can be queued from any
 * number of paths and still runs once.
 */
export const MoneyJobKind = {
  /** Credit loyalty points for a delivered order. Subject: order id. */
  OrderLoyaltyGrant: 'order.loyalty_grant',
  /** Pay the referral a customer's first closed order earns. Subject: order id. */
  OrderReferralReward: 'order.referral_reward',
  /** Issue the consumer tax invoice for a delivered order. Subject: order id. */
  OrderTaxInvoice: 'order.tax_invoice',
  /** Issue ClosetX's commission invoice to the store for a completed payout. Subject: payout id. */
  PayoutCommissionInvoice: 'payout.commission_invoice',
  /** Credit the commission an order no longer owes after a refund that came after its payout. Subject: refund id. */
  CommissionCredit: 'payout.commission_credit',
  /** Tell the admins a COD delivery collected less than was due. Subject: order id. */
  OrderCodShortfall: 'order.cod_shortfall',
  /** Send one refund leg to its rail (gateway) or park it on the payout desk. Subject: disbursement id. */
  RefundTenderLeg: 'refund.tender_leg',
  /** Refund a captured payment that no order can accept. Subject: orphan id. */
  OrphanRefund: 'orphan.refund',
  /** Restore redeemed points / claw back earned points for a refund. Subject: refund id. */
  RefundLoyaltyCreditBack: 'refund.loyalty_credit_back',
  /** Issue the credit note for a refund. Subject: refund id. */
  RefundCreditNote: 'refund.credit_note',
  /** Draw the PDF of an issued document (invoice or credit note) from its stored rows. Subject: document id. */
  DocumentRender: 'document.render',
  /** Issue the supplementary tax invoice for a held item the customer ends up keeping. Subject: held item id (payload: orderId). */
  HeldItemSupplementaryInvoice: 'held.supplementary_invoice',
  /** Tell the customer a refund is on its way. Subject: refund id. */
  RefundConsumerNotify: 'refund.consumer_notify',
} as const;

export type MoneyJobKindValue = (typeof MoneyJobKind)[keyof typeof MoneyJobKind];
