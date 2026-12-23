/**
 * Cancellation orchestrator — ONE transaction for everything that must be true of a cancelled
 * order, so there is no state in which an order is cancelled but its money is not made whole:
 *
 *   lock + validate → move to `cancelled` → release reservations still held by never-finalised
 *   items → fail any pending (COD) payment → restore redeemed loyalty points → create the
 *   refund for whatever was actually paid (header, lines, wallet credit, pending tender leg).
 *
 * If any step throws, the whole cancel rolls back and the caller sees the error; previously the
 * order was cancelled first and the refund attempted after, with the failure swallowed — the
 * customer's money was stranded behind a console line.
 *
 * The network-touching tail — the gateway leg, earned-points claw-back, the credit note, the push —
 * is queued as outbox jobs in this same transaction (`queueRefundEffects`), so it is neither lost
 * nor run twice.
 *
 * Promo/voucher redemption counters are deliberately NOT reverted on cancel:
 * `promotion_redemptions` rows are the immutable consumption audit (same stance
 * as accepted partial returns), and reverting would enable place→cancel coupon
 * farming.
 */
import { eq } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { orders } from '@/db/schema/index.js';
import type { Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { restoreRedeemedPointsOnCancel } from '@/shared/loyalty/grant.js';
import { restorePromotionUseOnCancel } from '@/shared/promotions/restore-redemptions.js';
import {
  createRefundForCancellationTx,
} from '@/shared/refunds/create-cancellation-refund.js';
import { failPendingPaymentsOnCancel } from '@/shared/payments/settle-cod.js';
import { releaseUnfinalizedReservations } from './release-reservations.js';
import { applyTransition } from './transition.js';
import { canTransition, isTerminal, type ActorType, type OrderStatus } from './state-machine.js';

export type CancelOrderInput = {
  orderId: string;
  actorType: ActorType;
  actorId: string;
  reason: string;
  metadata?: Record<string, unknown> | undefined;
  /**
   * Extra work that must commit or roll back WITH the cancel — an audit row, a marker. Runs last,
   * inside the cancel transaction, so if it throws the whole cancel (refund included) is undone.
   */
  inTx?: ((tx: Tx) => Promise<void>) | undefined;
};

/**
 * Takes the pool, not a transaction: the post-commit tail must not run until the cancel has
 * actually committed, which only the owner of the outermost transaction can guarantee.
 */
export async function cancelOrder(
  database: typeof Db,
  input: CancelOrderInput,
): Promise<{ orderId: string; previousStatus: OrderStatus; refundId: string | null }> {
  const { previousStatus, refund } = await database.transaction(async (tx) => {
    const [order] = await tx
      .select({ id: orders.id, status: orders.status })
      .from(orders)
      .where(eq(orders.id, input.orderId))
      .for('update');
    if (!order) {
      throw new AppError(404, ErrorCode.OrderNotFound, `Order ${input.orderId} not found`);
    }
    const previousStatus = order.status as OrderStatus;
    if (isTerminal(previousStatus)) {
      throw new AppError(
        409,
        ErrorCode.OrderCancellationNotAllowed,
        `Order ${input.orderId} is already in terminal state '${previousStatus}'`,
      );
    }
    if (!canTransition(previousStatus, 'cancelled', input.actorType)) {
      throw new AppError(
        409,
        ErrorCode.OrderCancellationNotAllowed,
        `Order ${input.orderId} cannot be cancelled from '${previousStatus}' by ${input.actorType}`,
      );
    }

    await applyTransition(tx, {
      orderId: input.orderId,
      toStatus: 'cancelled',
      actorType: input.actorType,
      actorId: input.actorId,
      reason: input.reason,
      metadata: { previousStatus, ...(input.metadata ?? {}) },
    });

    // Release reservations for items that never finalized (outcome-scoped — an
    // admin cancel of a delivered order must not touch other orders' reservations).
    await releaseUnfinalizedReservations(tx, input.orderId);
    // Kill any never-collected COD / pending gateway payment BEFORE the refund reads the basis,
    // so what is refunded is exactly what was really taken.
    await failPendingPaymentsOnCancel(tx, input.orderId);
    await restoreRedeemedPointsOnCancel(tx, input.orderId);
    // A delivered order's coupon was used for real (an admin can still cancel it afterwards); earlier ones give it back.
    if (previousStatus !== 'delivered') await restorePromotionUseOnCancel(tx, input.orderId);
    const refund = await createRefundForCancellationTx(tx, {
      orderId: input.orderId,
      reason: `order_cancelled:${input.reason}`,
      actor: { type: input.actorType, id: input.actorId },
    });

    await input.inTx?.(tx);

    return { previousStatus, refund };
  });

  return { orderId: input.orderId, previousStatus, refundId: refund?.refundId ?? null };
}
