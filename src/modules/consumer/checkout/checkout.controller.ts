/**
 * Consumer checkout. Scoped to the authenticated consumer — consumerId always comes
 * from the access token (auth.sub), never from the request body.
 *
 *   POST /quote      → dry-run pricing + stock + discount/coupon/voucher resolution
 *   POST /           → place an order (reuses the order-core placeOrder)
 *   GET  /orders     → this consumer's order history
 *   GET  /orders/:id → one order (ownership-enforced)
 *
 * The quote and the placement run the SAME computeQuote path, so the quoted total
 * equals the placed total.
 */
import { and, desc, eq } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { orders } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { leavesOf } from '@/shared/refunds/rollup.js';
import {
  RETURN_WINDOW_DAYS,
  isReturnableOutcome,
  type OrderItemOutcome,
} from '@/shared/returns/returnable.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { listOrderDocuments } from '@/shared/invoicing/order-documents.js';
import { placeOrder } from '@/shared/orders/place-order.js';
import { placeGroupOrder } from '@/shared/orders/place-group-order.js';
import { cancelOrder } from '@/shared/orders/cancel.js';
import { transitionOrder } from '@/shared/orders/transition.js';
import { verifyCheckoutSignature } from '@/shared/payments/razorpay.js';
import { getGateway } from '@/shared/payments/gateway.js';
import { mintGatewayCheckout } from '@/shared/payments/checkout-order.js';
import {
  failGatewayCheckout,
  settleGatewayCapture,
} from '@/shared/payments/settle-gateway.js';
import { payments } from '@/db/schema/index.js';
import type {
  CancelOrderBody,
  PaymentFailedBody,
  PlaceGroupOrderBody,
  PlaceOrderBody,
  VerifyPaymentBody,
} from './checkout.validators.js';

type Auth = AccessTokenPayload;
type PlaceInput = z.infer<typeof PlaceOrderBody>;

/** Place an order for the authenticated consumer. */
export async function placeConsumerOrder(input: { auth: Auth; body: PlaceInput }) {
  const { auth, body } = input;
  const idempotencyKey =
    body.idempotencyKey ?? newId(IdPrefix.Order).replace(/^ord_/, 'ik_');
  const result = await placeOrder(db, {
    consumerId: auth.sub,
    storeId: body.storeId,
    items: body.items,
    deliveryMethod: body.deliveryMethod,
    paymentMethod: body.paymentMethod,
    // No paymentOutcome: the server decides whether money arrived, not the caller.
    ...(body.addressId !== undefined && { addressId: body.addressId }),
    ...(body.couponCode !== undefined && { couponCode: body.couponCode }),
    ...(body.voucherCode !== undefined && { voucherCode: body.voucherCode }),
    ...(body.pointsToRedeem !== undefined && { pointsToRedeem: body.pointsToRedeem }),
    ...(body.applyWallet !== undefined && { applyWallet: body.applyWallet }),
    ...(body.buyerGstin !== undefined && { buyerGstin: body.buyerGstin }),
    ...(body.pickupSlotId !== undefined && { pickupSlotId: body.pickupSlotId }),
    ...(body.pickupSlotStart !== undefined && { pickupSlotStart: body.pickupSlotStart }),
    ...(body.pickupSlotEnd !== undefined && { pickupSlotEnd: body.pickupSlotEnd }),
    idempotencyKey,
    placedByActorType: 'consumer',
    placedByActorId: auth.sub,
  });
  return ok(result);
}

/**
 * Multi-retailer cart checkout: the server buckets the cart by store and places
 * one child order per store under ONE group — all-or-nothing (any failure
 * unwinds the placed siblings and 409s back to the client for a re-quote).
 */
export async function placeConsumerGroupOrder(input: {
  auth: Auth;
  body: z.infer<typeof PlaceGroupOrderBody>;
}) {
  const { auth, body } = input;
  const idempotencyKey =
    body.idempotencyKey ?? newId(IdPrefix.OrderGroup).replace(/^og_/, 'gik_');
  const result = await placeGroupOrder(db, {
    consumerId: auth.sub,
    items: body.items,
    deliveryMethod: body.deliveryMethod,
    paymentMethod: body.paymentMethod,
    // No paymentOutcome: the server decides whether money arrived, not the caller.
    ...(body.addressId !== undefined && { addressId: body.addressId }),
    ...(body.applyWallet !== undefined && { applyWallet: body.applyWallet }),
    ...(body.couponCode !== undefined && { couponCode: body.couponCode }),
    ...(body.voucherCode !== undefined && { voucherCode: body.voucherCode }),
    ...(body.pointsToRedeem !== undefined && { pointsToRedeem: body.pointsToRedeem }),
    ...(body.buyerGstin !== undefined && { buyerGstin: body.buyerGstin }),
    ...(body.pickupSlotId !== undefined && { pickupSlotId: body.pickupSlotId }),
    ...(body.pickupSlotStart !== undefined && { pickupSlotStart: body.pickupSlotStart }),
    ...(body.pickupSlotEnd !== undefined && { pickupSlotEnd: body.pickupSlotEnd }),
    idempotencyKey,
    placedByActorType: 'consumer',
    placedByActorId: auth.sub,
  });
  return ok(result);
}

function orderListRow(
  o: typeof orders.$inferSelect & {
    items: { listingNameSnap: string; brandSnap: string; galleryImageSnap: string | null; qty: number }[];
  },
) {
  return {
    id: o.id,
    groupId: o.groupId,
    storeId: o.storeId,
    storeName: o.storeNameSnap,
    status: o.status,
    deliveryMethod: o.deliveryMethod,
    paymentMethod: o.paymentMethod,
    paymentMethodLabel: o.paymentMethodLabel,
    grandTotalPaise: o.grandTotalPaise,
    placedAt: o.placedAt,
    deliveredAt: o.deliveredAt,
    // Line preview so the history list can render a real card (thumbnail, item
    // name, "+2 more") without an N+1 detail fetch per row.
    itemCount: o.items.reduce((s, it) => s + it.qty, 0),
    items: o.items.map((it) => ({
      name: it.listingNameSnap,
      brand: it.brandSnap,
      image: it.galleryImageSnap,
      qty: it.qty,
    })),
  };
}

/** This consumer's orders, newest first. */
export async function listOrders(input: { auth: Auth }) {
  const rows = await db.query.orders.findMany({
    where: eq(orders.consumerId, input.auth.sub),
    orderBy: [desc(orders.placedAt)],
    with: {
      items: {
        columns: { listingNameSnap: true, brandSnap: true, galleryImageSnap: true, qty: true },
      },
    },
  });
  return ok(rows.map(orderListRow));
}

/**
 * Consumer-initiated cancellation. Ownership enforced here; the state machine
 * decides whether 'consumer' may cancel from the order's current status
 * (pending/payment_failed/confirmed/accepted — not after packing).
 */
export async function cancelConsumerOrder(input: {
  auth: Auth;
  id: string;
  body: z.infer<typeof CancelOrderBody>;
}) {
  const order = await db.query.orders.findFirst({
    where: and(eq(orders.id, input.id), eq(orders.consumerId, input.auth.sub)),
    columns: { id: true },
  });
  if (!order) throw new AppError(404, ErrorCode.NotFound, 'Order not found');
  const result = await cancelOrder(db, {
    orderId: input.id,
    actorType: 'consumer',
    actorId: input.auth.sub,
    reason: input.body.reason ?? 'Cancelled by customer',
  });
  return ok(result);
}

/** Assert every payment row on this gateway order belongs to the caller. */
async function assertGatewayOrderOwnership(gatewayOrderId: string, consumerId: string) {
  const rows = await db.query.payments.findMany({
    where: eq(payments.gatewayOrderId, gatewayOrderId),
    with: { order: { columns: { consumerId: true } } },
  });
  if (rows.length === 0) {
    throw new AppError(404, ErrorCode.NotFound, 'Unknown payment reference');
  }
  if (rows.some((r) => r.order.consumerId !== consumerId)) {
    throw new AppError(403, ErrorCode.Forbidden, 'Payment does not belong to you');
  }
}

/**
 * Razorpay Checkout succeeded on the device: verify the HMAC-signed triplet,
 * then settle the pending payment row(s) — flips them succeeded and confirms/
 * routes the order(s). Idempotent; the webhook is the belt-and-braces twin.
 */
export async function verifyPayment(input: { auth: Auth; body: z.infer<typeof VerifyPaymentBody> }) {
  const { body } = input;
  await assertGatewayOrderOwnership(body.razorpayOrderId, input.auth.sub);
  const okSig = verifyCheckoutSignature({
    razorpayOrderId: body.razorpayOrderId,
    razorpayPaymentId: body.razorpayPaymentId,
    signature: body.razorpaySignature,
  });
  if (!okSig) {
    throw new AppError(400, ErrorCode.ValidationError, 'Payment signature verification failed');
  }
  // The signature proves the ids belong together, not how much was paid or whether it was
  // captured — ask the gateway. A payment it cannot find is not settled on the client's word.
  const payment = await getGateway().fetchPayment(body.razorpayPaymentId);
  if (!payment) {
    throw new AppError(409, ErrorCode.PaymentFailed, 'Payment not found at the gateway yet — try again shortly');
  }
  const r = await settleGatewayCapture(db, { gatewayOrderId: body.razorpayOrderId, payment });
  return ok({ verified: r.verdict === 'captured', orderIds: r.settledOrderIds });
}

/** Checkout dismissed / failed on the device — fail the pending attempt so retry owns it. */
export async function reportPaymentFailed(input: {
  auth: Auth;
  body: z.infer<typeof PaymentFailedBody>;
}) {
  await assertGatewayOrderOwnership(input.body.razorpayOrderId, input.auth.sub);
  const r = await failGatewayCheckout(db, {
    gatewayOrderId: input.body.razorpayOrderId,
    failureCode: 'checkout_abandoned',
    ...(input.body.reason ? { failureMessage: input.body.reason } : {}),
  });
  return ok({ failedOrderIds: r.failedOrderIds });
}

/**
 * Retry payment on an order whose gateway attempt failed (or is still pending
 * after an abandoned Checkout). Supersedes the old attempt, mints a fresh
 * Razorpay order, moves payment_failed → pending, returns a new Checkout block.
 */
export async function retryPayment(input: { auth: Auth; id: string }) {
  const order = await db.query.orders.findFirst({
    where: and(eq(orders.id, input.id), eq(orders.consumerId, input.auth.sub)),
  });
  if (!order) throw new AppError(404, ErrorCode.NotFound, 'Order not found');
  if (order.status !== 'payment_failed' && order.status !== 'pending') {
    throw new AppError(409, ErrorCode.InvalidState, `Order is ${order.status} — nothing to pay`);
  }
  const succeeded = await db.query.payments.findFirst({
    where: and(eq(payments.orderId, order.id), eq(payments.status, 'succeeded')),
  });
  if (succeeded) {
    throw new AppError(409, ErrorCode.InvalidState, 'Order is already paid');
  }
  const last = await db.query.payments.findFirst({
    where: eq(payments.orderId, order.id),
    orderBy: (p, { desc: d }) => d(p.initiatedAt),
  });
  if (!last) throw new AppError(409, ErrorCode.InvalidState, 'Order has no payment attempt');

  const block = await mintGatewayCheckout({
    amountPaise: last.amountPaise,
    receipt: order.id,
    notes: { orderId: order.id, retryOf: last.id },
  });
  const newPaymentId = newId(IdPrefix.Payment);
  await db.transaction(async (tx) => {
    if (last.status === 'pending') {
      await tx
        .update(payments)
        .set({ status: 'superseded' })
        .where(and(eq(payments.id, last.id), eq(payments.status, 'pending')));
    }
    await tx.insert(payments).values({
      id: newPaymentId,
      orderId: order.id,
      method: last.method,
      amountPaise: last.amountPaise,
      status: 'pending',
      gatewayOrderId: block.gatewayOrderId,
      previousPaymentId: last.id,
      idempotencyKey: `${last.idempotencyKey}#r${Date.now().toString(36)}`,
    });
  });
  if (order.status === 'payment_failed') {
    await transitionOrder(db, {
      orderId: order.id,
      toStatus: 'pending',
      actorType: 'consumer',
      actorId: input.auth.sub,
      reason: 'payment_retry',
      metadata: { paymentId: newPaymentId },
    });
  }
  return ok({ orderId: order.id, payment: block });
}

/**
 * Retry payment for a whole (multi-store) group: supersedes each child's failed/
 * abandoned attempt, mints ONE fresh Razorpay order across the children, and
 * returns a single Checkout block. Mirror of retryPayment for group checkouts.
 */
export async function retryGroupPayment(input: { auth: Auth; groupId: string }) {
  const children = await db.query.orders.findMany({
    where: and(eq(orders.groupId, input.groupId), eq(orders.consumerId, input.auth.sub)),
  });
  if (children.length === 0) throw new AppError(404, ErrorCode.NotFound, 'Group not found');
  const payable = children.filter(
    (o) => o.status === 'pending' || o.status === 'payment_failed',
  );
  if (payable.length === 0) {
    throw new AppError(409, ErrorCode.InvalidState, 'Nothing awaiting payment in this group');
  }

  // Latest non-succeeded attempt per payable child.
  const attempts: Array<{ orderId: string; last: typeof payments.$inferSelect }> = [];
  for (const o of payable) {
    const succeeded = await db.query.payments.findFirst({
      where: and(eq(payments.orderId, o.id), eq(payments.status, 'succeeded')),
    });
    if (succeeded) continue;
    const last = await db.query.payments.findFirst({
      where: eq(payments.orderId, o.id),
      orderBy: (p, { desc: d }) => d(p.initiatedAt),
    });
    if (last) attempts.push({ orderId: o.id, last });
  }
  if (attempts.length === 0) {
    throw new AppError(409, ErrorCode.InvalidState, 'Group is already paid');
  }
  const chargePaise = attempts.reduce((s, a) => s + a.last.amountPaise, 0);

  const block = await mintGatewayCheckout({
    amountPaise: chargePaise,
    receipt: input.groupId,
    notes: { groupId: input.groupId, retry: 'true' },
  });
  const suffix = Date.now().toString(36);
  await db.transaction(async (tx) => {
    for (const a of attempts) {
      if (a.last.status === 'pending') {
        await tx
          .update(payments)
          .set({ status: 'superseded' })
          .where(and(eq(payments.id, a.last.id), eq(payments.status, 'pending')));
      }
      await tx.insert(payments).values({
        id: newId(IdPrefix.Payment),
        orderId: a.orderId,
        method: a.last.method,
        amountPaise: a.last.amountPaise,
        status: 'pending',
        gatewayOrderId: block.gatewayOrderId,
        previousPaymentId: a.last.id,
        idempotencyKey: `${a.last.idempotencyKey}#r${suffix}`,
      });
    }
  });
  for (const o of payable) {
    if (o.status === 'payment_failed') {
      await transitionOrder(db, {
        orderId: o.id,
        toStatus: 'pending',
        actorType: 'consumer',
        actorId: input.auth.sub,
        reason: 'payment_retry',
      }).catch(() => undefined);
    }
  }
  return ok({ groupId: input.groupId, payment: block });
}

/* ── Return eligibility ───────────────────────────────────────────────────── */

/**
 * Whether this order can still be returned, and until when.
 *
 * Computed here because only the server has the inputs: the delivery timestamp,
 * each item's outcome, and the `final_sale` policy FROZEN at placement (so a
 * later policy change cannot retroactively block or unblock a past order). The
 * app previously ran its own day counter against a constant, which was a second
 * copy of a rule that lives in open-return.ts and could silently drift from it.
 */
function returnPolicyFor(o: {
  status: string;
  deliveredAt: Date | null;
  items: { id: string; outcome: string; listingPolicySnap: string }[];
}) {
  const windowDays = RETURN_WINDOW_DAYS;

  if (o.status !== 'delivered' || !o.deliveredAt) {
    return { eligible: false, windowDays, deadline: null as string | null, reason: 'not_delivered', items: [] };
  }

  const deadline = new Date(o.deliveredAt.getTime() + windowDays * 24 * 60 * 60 * 1000);
  const expired = Date.now() > deadline.getTime();

  // Per item, so the app can grey out exactly the lines it cannot send back
  // instead of hiding them or failing at submit.
  const items = o.items.map((it) => {
    const finalSale = it.listingPolicySnap === 'final_sale';
    const outcomeOk = isReturnableOutcome(it.outcome as OrderItemOutcome);
    return {
      orderItemId: it.id,
      eligible: !expired && !finalSale && outcomeOk,
      reason: expired ? 'window_expired' : finalSale ? 'final_sale' : outcomeOk ? null : 'already_returned',
    };
  });

  return {
    eligible: !expired && items.some((i) => i.eligible),
    windowDays,
    deadline: deadline.toISOString(),
    reason: expired ? 'window_expired' : null,
    items,
  };
}

/** One order with line items — ownership enforced via the consumerId filter. */
type OrderRow = typeof orders.$inferSelect;

/** Consumer-safe order-item projection — drops internal tax/promo allocations + hsn/gstRate. */
/** Compact per-item try-on state for the consumer app's at-door UI. */
function doorItemState(
  customerDoorChoice: 'keep' | 'return' | null,
  agentDoorDecision: 'accept_return' | 'reject_return' | null,
):
  | 'undecided'
  | 'kept'
  | 'return_requested'
  | 'return_accepted'
  | 'return_rejected' {
  if (agentDoorDecision === 'accept_return') return 'return_accepted';
  if (agentDoorDecision === 'reject_return') return 'return_rejected';
  if (customerDoorChoice === 'keep') return 'kept';
  if (customerDoorChoice === 'return') return 'return_requested';
  return 'undecided';
}

function shapeOrderItem(it: {
  id: string; listingId: string; variantId: string;
  listingNameSnap: string; brandSnap: string; categorySnap: string;
  galleryImageSnap: string | null; attributesLabelSnap: string; listingPolicySnap: string;
  qty: number; unitPricePaise: number; lineSubtotalPaise: number; netLinePaise: number; outcome: string;
  customerDoorChoice?: 'keep' | 'return' | null;
  agentDoorDecision?: 'accept_return' | 'reject_return' | null;
  agentReturnReason?: string | null;
}) {
  return {
    id: it.id,
    listingId: it.listingId,
    variantId: it.variantId,
    listingNameSnap: it.listingNameSnap,
    brandSnap: it.brandSnap,
    categorySnap: it.categorySnap,
    galleryImageSnap: it.galleryImageSnap,
    attributesLabelSnap: it.attributesLabelSnap,
    listingPolicySnap: it.listingPolicySnap,
    qty: it.qty,
    unitPricePaise: it.unitPricePaise,
    lineSubtotalPaise: it.lineSubtotalPaise,
    netLinePaise: it.netLinePaise,
    outcome: it.outcome,
    // Live customer-driven try-on staging (only meaningful while status === 'at_door').
    customerDoorChoice: it.customerDoorChoice ?? null,
    agentDoorDecision: it.agentDoorDecision ?? null,
    agentReturnReason: it.agentReturnReason ?? null,
    doorState: doorItemState(it.customerDoorChoice ?? null, it.agentDoorDecision ?? null),
  };
}

/**
 * Consumer-safe order-detail projection. Whitelist (default-deny) so no internal
 * column ever leaks to the app: strips agentHandoffCode, routing internals, fee/TCS
 * snaps, cod cash, idempotencyKey, PII-scrub marker, etc. KEEPS deliveryOtp +
 * pickupCode — those are the consumer's own handover proofs.
 */
function shapeOrderDetail(
  o: OrderRow & {
    items: Parameters<typeof shapeOrderItem>[0][];
    store?: { lat: number | null; lng: number | null; contactPhone: string | null } | null;
    refunds?: {
      id: string;
      totalRefundPaise: number;
      status: string;
      reason: string | null;
      createdAt: Date;
      completedAt: Date | null;
      disbursements?: {
        id: string;
        destination: string;
        amountPaise: number;
        status: 'pending' | 'processing' | 'succeeded' | 'failed';
        settledAt: Date | null;
        previousDisbursementId: string | null;
        cashHandover?: { channel: string; handedAt: Date } | null;
      }[];
    }[];
    payments?: { status: string; amountPaise: number }[];
  },
) {
  /**
   * How much money the shopper has actually put toward this order.
   *
   * The authoritative "was the shopper charged" signal, used to word
   * cancellation/return copy honestly: amountPaidPaise === 0 means nothing was
   * ever taken, so promising a refund is a lie.
   *
   * TWO sources, because a shopper can pay two ways at once:
   *   • SUCCEEDED gateway/COD payments (pending/failed/superseded are not money
   *     in hand), PLUS
   *   • the wallet balance applied at placement (`walletAppliedPaise`) — real
   *     money that came out of the shopper's wallet and gets refunded on a
   *     cancel/return. Omitting it made a FULLY WALLET-FUNDED order (₹0 gateway
   *     payment) read as "nothing was charged" while a wallet refund existed.
   * The two are disjoint (wallet portion + gateway portion = total), so summing
   * them never double-counts. Refund amounts/status are shown separately via the
   * `refunds` array; this is only the "did any money move in" gate.
   */
  const amountPaidPaise =
    (o.payments ?? [])
      .filter((p) => p.status === 'succeeded')
      .reduce((sum, p) => sum + p.amountPaise, 0) + (o.walletAppliedPaise ?? 0);
  return {
    amountPaidPaise,
    id: o.id,
    groupId: o.groupId,
    storeId: o.storeId,
    addressId: o.addressId,
    deliveryMethod: o.deliveryMethod,
    paymentMethod: o.paymentMethod,
    paymentMethodLabel: o.paymentMethodLabel,
    status: o.status,
    // own PII snapshot
    consumerNameSnap: o.consumerNameSnap,
    consumerEmailSnap: o.consumerEmailSnap,
    consumerPhoneSnap: o.consumerPhoneSnap,
    addressLine1Snap: o.addressLine1Snap,
    addressLine2Snap: o.addressLine2Snap,
    addressCitySnap: o.addressCitySnap,
    addressPincodeSnap: o.addressPincodeSnap,
    addressStateCodeSnap: o.addressStateCodeSnap,
    addressLatSnap: o.addressLatSnap,
    addressLngSnap: o.addressLngSnap,
    // store snapshot
    storeNameSnap: o.storeNameSnap,
    storeAddressSnap: o.storeAddressSnap,
    storeGstinSnap: o.storeGstinSnap,
    storeStateCodeSnap: o.storeStateCodeSnap,
    // Live store contact/geo (NOT snapshotted) — powers "Get directions" and
    // "Call store" on a pickup order. Only these three columns; nothing else of
    // the store row is consumer-safe.
    storeLat: o.store?.lat ?? null,
    storeLng: o.store?.lng ?? null,
    storePhone: o.store?.contactPhone ?? null,
    // pricing snapshot
    itemsSubtotalPaise: o.itemsSubtotalPaise,
    retailerPromoPaise: o.retailerPromoPaise,
    platformPromoPaise: o.platformPromoPaise,
    couponPaise: o.couponPaise,
    pointsRedeemedPaise: o.pointsRedeemedPaise,
    walletAppliedPaise: o.walletAppliedPaise,
    taxPaise: o.taxPaise,
    taxSplitKind: o.taxSplitKind,
    cgstPaise: o.cgstPaise,
    sgstPaise: o.sgstPaise,
    igstPaise: o.igstPaise,
    deliveryFeePaise: o.deliveryFeePaise,
    handlingFeePaise: o.handlingFeePaise,
    convenienceFeePaise: o.convenienceFeePaise,
    grandTotalPaise: o.grandTotalPaise,
    loyaltyEarnedPoints: o.loyaltyEarnedPoints,
    // consumer-facing handover proofs — KEEP
    deliveryOtp: o.deliveryOtp,
    pickupCode: o.pickupCode,
    // pickup slot + try-on window (consumer-facing)
    pickupSlotId: o.pickupSlotId,
    pickupSlotStart: o.pickupSlotStart,
    pickupSlotEnd: o.pickupSlotEnd,
    doorWindowExpiresAt: o.doorWindowExpiresAt,
    doorWindowExtendedAt: o.doorWindowExtendedAt,
    // Return eligibility, computed SERVER-side. It depends on deliveredAt, the
    // per-item outcome and the final_sale policy frozen at placement — the app
    // cannot derive any of that, and its local 7-day counter was a second copy
    // of a rule that only lives here (open-return.ts).
    returnPolicy: returnPolicyFor(o),
    /**
     * Refunds raised against this order.
     *
     * Previously a refund was only visible through /consumer/returns, i.e. only
     * when it came from a RETURN. A cancelled prepaid order also raises one, and
     * the customer had no way to see that it existed, its amount or its status —
     * the app could only say "you will be refunded" and hope.
     */
    refunds: (o.refunds ?? []).map((r) => {
      // Leaves only — never show a leg a retry has already superseded.
      const legs = leavesOf(r.disbursements ?? []);
      const primary = [...legs].sort((a, b) => b.amountPaise - a.amountPaise)[0] ?? null;
      return {
        id: r.id,
        amountPaise: r.totalRefundPaise,
        status: r.status,
        reason: r.reason,
        createdAt: r.createdAt,
        completedAt: r.completedAt,
        /**
         * WHERE the money is actually going, per leg.
         *
         * Without this the app hard-coded "back on your original payment method" for
         * every refund — untrue for a wallet credit, and outright false for a COD
         * refund that is handed over as cash. `gatewayRef` is deliberately NOT
         * projected: it carries pay_/rfnd_/MANUAL-<bank ref> internals.
         */
        disbursements: legs.map((d) => ({
          id: d.id,
          destination: d.destination,
          amountPaise: d.amountPaise,
          status: d.status,
          settledAt: d.settledAt,
          cashChannel: d.cashHandover?.channel ?? null,
        })),
        /** Largest leg — drives the single-line copy. */
        primaryDestination: primary?.destination ?? null,
        primaryCashChannel: primary?.cashHandover?.channel ?? null,
      };
    }),
    // timestamps
    placedAt: o.placedAt,
    acceptedAt: o.acceptedAt,
    packedAt: o.packedAt,
    deliveredAt: o.deliveredAt,
    closedAt: o.closedAt,
    items: o.items.map(shapeOrderItem),
  };
}

/** The customer's own tax invoices and credit notes for an order, as signed PDF links. */
export async function getOrderDocuments(input: { auth: Auth; id: string }) {
  const order = await db.query.orders.findFirst({
    where: and(eq(orders.id, input.id), eq(orders.consumerId, input.auth.sub)),
    columns: { id: true },
  });
  if (!order) throw new AppError(404, ErrorCode.OrderNotFound, 'Order not found');
  return ok(await listOrderDocuments(order.id));
}

export async function getOrder(input: { auth: Auth; id: string }) {
  const order = await db.query.orders.findFirst({
    where: and(eq(orders.id, input.id), eq(orders.consumerId, input.auth.sub)),
    with: {
      items: true,
      store: { columns: { lat: true, lng: true, contactPhone: true } },
      refunds: {
        columns: {
          id: true, totalRefundPaise: true, status: true,
          reason: true, createdAt: true, completedAt: true,
        },
        with: {
          disbursements: {
            columns: {
              id: true, destination: true, amountPaise: true,
              status: true, settledAt: true, previousDisbursementId: true,
            },
            with: { cashHandover: { columns: { channel: true, handedAt: true } } },
          },
        },
      },
      // Payment rows, so the shaper can tell the app whether the shopper was
      // ACTUALLY charged. Without this the app inferred "money moved" from status
      // alone and told a cancelled/returned shopper "you've been refunded" even
      // when the payment failed and nothing was ever captured.
      payments: { columns: { status: true, amountPaise: true } },
    },
  });
  if (!order) throw new AppError(404, ErrorCode.NotFound, 'Order not found');
  return ok(shapeOrderDetail(order));
}
