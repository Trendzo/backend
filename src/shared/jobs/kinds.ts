/**
 * Every outbox job kind, in one place. A kind names exactly one handler (see `handlers.ts`),
 * and `(kind, subjectId)` is the idempotency key — so the same work can be queued from any
 * number of paths and still runs once.
 */
export const MoneyJobKind = {
  /** Credit loyalty points for a delivered order. Subject: order id. */
  OrderLoyaltyGrant: 'order.loyalty_grant',
  /** Issue the consumer tax invoice for a delivered order. Subject: order id. */
  OrderTaxInvoice: 'order.tax_invoice',
  /** Issue the platform's commission invoice to the store for a delivered order. Subject: order id. */
  OrderCommissionInvoice: 'order.commission_invoice',
  /** Tell the admins a COD delivery collected less than was due. Subject: order id. */
  OrderCodShortfall: 'order.cod_shortfall',
} as const;

export type MoneyJobKindValue = (typeof MoneyJobKind)[keyof typeof MoneyJobKind];
