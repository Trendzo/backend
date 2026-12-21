/**
 * Full-order refund for a cancelled order.
 *
 * Base = money truth, not line-sum:
 *   refundable = (walletAppliedPaise + Σ succeeded payments) − Σ prior refunds
 * A base ≤ 0 returns null — that single check is both the skip for unpaid orders
 * (COD not collected, payment pending/failed) AND the idempotency guard: a second
 * cancellation refund computes zero and creates nothing.
 *
 * The header total is the full paid remainder (it exceeds the item-line sum by the
 * paid fees — delivery/handling); refund_lines carry the per-item breakdown for lines
 * not already refunded by a prior per-return refund. Settlement payout-math and
 * credit-note issuance read header and lines independently.
 *
 * All of the arithmetic now lives in `loadRefundBasis`/`splitRefundTenders`, shared
 * with the returns path.
 *
 * Two halves, deliberately split:
 *   `createRefundForCancellationTx`  the refund header, lines, wallet credit and the pending
 *                                    tender leg — pure DB work that runs INSIDE the cancel
 *                                    transaction, so an order is never cancelled without the
 *                                    refund it owes, and a refund failure rolls the cancel back.
 *   `finishCancellationRefund`       after commit: settle the tender leg, claw back earned
 *                                    points, issue the credit note, tell the customer.
 */
import { eq } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { orderItems, orders, refundDisbursements, refundLines, refunds } from '@/db/schema/index.js';
import type { Tx } from '@/shared/db/executor.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { isRazorpayActive } from '@/shared/payments/razorpay.js';
import { simulatedMoneyAllowed } from '@/shared/payments/simulation-guard.js';
import { resolveTenderDestination } from '@/shared/refunds/resolve-destination.js';
import type { ActorType } from '@/shared/orders/state-machine.js';
import { settleRefundPostCommit, type RefundPostCommit } from '@/shared/refunds/create-refund.js';
import {
  loadRefundBasis,
  requireSourcePayment,
  splitRefundTenders,
} from '@/shared/refunds/refund-basis.js';
import { rollUpRefundStatus } from '@/shared/refunds/rollup.js';
import { applyWalletDelta } from '@/shared/wallet/apply-delta.js';
import { notifyConsumer } from '@/shared/notify-consumer.js';

export type CancellationRefund = {
  refundId: string;
  totalRefundPaise: number;
  disbursementIds: string[];
  /** What the post-commit stage needs, so it never re-reads a half-written tree. */
  post: RefundPostCommit;
  consumerId: string;
  walletPortionPaise: number;
};

export async function createRefundForCancellationTx(
  tx: Tx,
  input: { orderId: string; reason: string; actor: { type: ActorType; id: string } },
): Promise<CancellationRefund | null> {
  // Serialise refund creation per order: two concurrent calls would otherwise both read the same
  // paid-minus-refunded base and each create a full refund.
  await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, input.orderId)).for('update');

  const basis = await loadRefundBasis(tx, input.orderId);
  const refundable = basis.refundablePaise;
  if (refundable <= 0) return null;

  // ── Per-item lines for items not already refunded by a prior refund ──
  const items = await tx.query.orderItems.findMany({
    where: eq(orderItems.orderId, basis.orderId),
  });
  const lineRows = items
    .filter((it) => !basis.priorRefundedItemIds.has(it.id))
    .map((it) => ({
      orderItemId: it.id,
      refundedAmountPaise: it.netLinePaise,
      couponClawbackPaise: it.couponAllocPaise,
      pointsClawbackPaise: it.pointsAllocPaise,
      taxRefundPaise: it.gstAllocPaise,
    }));

  const { walletPortion, originalTenderPortion } = splitRefundTenders(basis, refundable);
  const sourcePayment = originalTenderPortion > 0 ? requireSourcePayment(basis) : null;

  const refundId = newId(IdPrefix.Refund);
  const disbursementIds: string[] = [];
  let tenderDisbursementId: string | null = null;
  let tenderDestination: 'original_tender' | 'manual_payout' | null = null;

  await tx.insert(refunds).values({
    id: refundId,
    orderId: basis.orderId,
    totalRefundPaise: refundable,
    status: 'processing',
    reason: input.reason,
  });

  for (const ln of lineRows) {
    await tx.insert(refundLines).values({
      id: newId(IdPrefix.RefundLine),
      refundId,
      orderItemId: ln.orderItemId,
      refundedAmountPaise: ln.refundedAmountPaise,
      couponClawbackPaise: ln.couponClawbackPaise,
      pointsClawbackPaise: ln.pointsClawbackPaise,
      taxRefundPaise: ln.taxRefundPaise,
    });
  }

  if (walletPortion > 0) {
    await applyWalletDelta(tx, {
      consumerId: basis.consumerId,
      deltaPaise: walletPortion,
      kind: 'refund_credit',
      refOrderId: basis.orderId,
      refRefundId: refundId,
      note: `Cancellation refund ${refundId}`,
    });
    const did = newId(IdPrefix.RefundDisbursement);
    disbursementIds.push(did);
    await tx.insert(refundDisbursements).values({
      id: did,
      refundId,
      destination: 'wallet',
      sourcePaymentId: null,
      amountPaise: walletPortion,
      status: 'succeeded',
      gatewayRef: null,
      settledAt: new Date(),
    });
  }

  // Non-wallet leg, rail decided at write time. A cancellation has nobody visiting
  // the customer, so a COD order resolves to `manual_payout` and parks on the admin
  // desk rather than silently "completing" with no money moved.
  if (originalTenderPortion > 0 && sourcePayment) {
    const rail = resolveTenderDestination({
      sourceGatewayRef: sourcePayment.gatewayRef,
      sourcePaymentMethod: sourcePayment.method,
      channel: 'cancellation',
      handover: null,
      gatewayActive: isRazorpayActive(),
      simulationAllowed: simulatedMoneyAllowed(),
    });
    const destination = rail.destination === 'cash' ? 'manual_payout' : rail.destination;
    const did = newId(IdPrefix.RefundDisbursement);
    disbursementIds.push(did);
    tenderDisbursementId = did;
    tenderDestination = destination;
    await tx.insert(refundDisbursements).values({
      id: did,
      refundId,
      destination,
      sourcePaymentId: sourcePayment.id,
      amountPaise: originalTenderPortion,
      status: 'pending',
      ...(rail.destination === 'manual_payout' ? { settlementNote: rail.reason } : {}),
    });
  }

  await rollUpRefundStatus(tx, refundId);

  return {
    refundId,
    totalRefundPaise: refundable,
    disbursementIds,
    consumerId: basis.consumerId,
    walletPortionPaise: walletPortion,
    post: {
      refundId,
      orderId: basis.orderId,
      totalRefundPaise: refundable,
      disbursementIds,
      tenderDisbursementId,
      tenderPortionPaise: originalTenderPortion,
      tenderDestination,
      sourceGatewayRef: sourcePayment?.gatewayRef ?? null,
      // Redeemed points are restored once per CANCELLED ORDER by the cancel transaction itself
      // (`restoreRedeemedPointsOnCancel`), whether or not a refund exists — a COD order refunds
      // nothing but still spent points. Counting them here too would credit them twice.
      pointsRedeemedClawbackPaise: 0,
      // Sizes the earned-points claw-back for an order that had already been delivered.
      refundedLinesTotalPaise: lineRows.reduce((acc, ln) => acc + ln.refundedAmountPaise, 0),
      reason: input.reason,
    },
  };
}

/** After the cancel transaction commits: settle the tender leg, loyalty claw-back, credit note, notify. */
export async function finishCancellationRefund(
  database: typeof Db,
  refund: CancellationRefund,
): Promise<void> {
  await settleRefundPostCommit(database, refund.post);

  await notifyConsumer({
    consumerId: refund.consumerId,
    kind: 'refund',
    title: 'Refund initiated',
    body: `₹${(refund.totalRefundPaise / 100).toFixed(2)} is on its way back to your ${refund.walletPortionPaise === refund.totalRefundPaise ? 'wallet' : 'original payment method'}.`,
    deepLink: `/orders/${refund.post.orderId}`,
    payload: {
      orderId: refund.post.orderId,
      refundId: refund.refundId,
      totalRefundPaise: refund.totalRefundPaise,
    },
  }).catch(() => undefined);
}

/**
 * Standalone entry (admin repair, tests): create the refund in its own transaction, then finish it.
 * The cancel flow does NOT use this — it calls the two halves around its own transaction.
 */
export async function createRefundForCancellation(
  database: typeof Db,
  input: { orderId: string; reason: string; actor: { type: ActorType; id: string } },
): Promise<{ refundId: string; totalRefundPaise: number; disbursementIds: string[] } | null> {
  const refund = await database.transaction((tx) => createRefundForCancellationTx(tx, input));
  if (!refund) return null;
  await finishCancellationRefund(database, refund);
  return {
    refundId: refund.refundId,
    totalRefundPaise: refund.totalRefundPaise,
    disbursementIds: refund.disbursementIds,
  };
}
