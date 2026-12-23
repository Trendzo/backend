/**
 * Complete a delivery as ONE atomic unit — every path that hands goods over (driver, retailer,
 * admin on behalf of the store, counter pickup) goes through here.
 *
 *   lock the order → (pickup: consume the code) → move to `delivered` (validates the state, settles
 *   COD, queues the post-delivery jobs) → decrement stock → record the delivery attempt.
 *
 * Before this, each controller decremented stock and wrote the attempt in a transaction of its own
 * and only THEN asked the funnel to move the order. A replayed or concurrent request decremented
 * stock twice before the funnel refused it, and a crash between the two left stock gone from an
 * order that never delivered. The move now happens first, inside the same transaction, so a lost
 * race or a rejected cash report rolls everything back and a replay changes nothing.
 */
import { eq, sql } from 'drizzle-orm';
import { setStockContext } from '@/shared/inventory/stock-context.js';
import { deliveryAttempts, orderItems, orders, variants } from '@/db/schema/index.js';
import { inTransaction, type DbOrTx, type Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import type { DeliveryCash } from '@/shared/payments/settle-cod.js';
import { applyTransition, type TransitionResult } from './transition.js';
import type { ActorType } from './state-machine.js';

export type CompleteDeliveryInput = {
  orderId: string;
  actor: { type: ActorType; id: string };
  reason: string;
  metadata?: Record<string, unknown>;
  /** Proof-of-delivery row for courier deliveries. Omit for a counter pickup (no courier leg). */
  attempt?: {
    deliveryAgentId: string | null;
    note?: string | null;
    proofPhotos?: string[];
    signatureUrl?: string | null;
  };
  /** Cash reported at delivery. See `TransitionInput.delivery`. */
  delivery?: DeliveryCash;
  /**
   * Runs inside the transaction once the order is locked and before anything moves — for a
   * precondition that must be consumed atomically with the delivery (the pickup code).
   */
  beforeMove?: (tx: Tx) => Promise<void>;
};

/**
 * Finalise stock for a delivered order: the units leave inventory and the reservation is released.
 * Door visits keep their own per-item accounting and do not use this.
 */
async function finalizeStock(tx: Tx, orderId: string): Promise<void> {
  const items = await tx
    .select({ variantId: orderItems.variantId, qty: orderItems.qty })
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId));
  await setStockContext(tx, { reason: 'order_confirmation', actorKind: 'system', refKind: 'order', refId: orderId });
  for (const it of items) {
    await tx
      .update(variants)
      .set({
        stock: sql`${variants.stock} - ${it.qty}`,
        reserved: sql`GREATEST(${variants.reserved} - ${it.qty}, 0)`,
      })
      .where(eq(variants.id, it.variantId));
  }
}

export async function completeDelivery(
  database: DbOrTx,
  input: CompleteDeliveryInput,
): Promise<TransitionResult & { attemptNumber: number | null }> {
  return inTransaction(database, async (tx) => {
    // Lock first: a concurrent or replayed request waits here, then sees the committed status.
    const [locked] = await tx
      .select({ id: orders.id })
      .from(orders)
      .where(eq(orders.id, input.orderId))
      .for('update');
    if (!locked) {
      throw new AppError(404, ErrorCode.OrderNotFound, `Order ${input.orderId} not found`);
    }

    await input.beforeMove?.(tx);

    let attemptNumber: number | null = null;
    if (input.attempt) {
      const [latest] = await tx
        .select({ n: sql<number>`coalesce(max(${deliveryAttempts.attemptNumber}), 0)::int` })
        .from(deliveryAttempts)
        .where(eq(deliveryAttempts.orderId, input.orderId));
      attemptNumber = (latest?.n ?? 0) + 1;
    }

    const moved = await applyTransition(tx, {
      orderId: input.orderId,
      toStatus: 'delivered',
      actorType: input.actor.type,
      actorId: input.actor.id,
      reason: input.reason,
      metadata: { ...(attemptNumber !== null ? { attemptNumber } : {}), ...(input.metadata ?? {}) },
      ...(input.delivery ? { delivery: input.delivery } : {}),
    });

    await finalizeStock(tx, input.orderId);

    if (input.attempt) {
      await tx.insert(deliveryAttempts).values({
        id: newId(IdPrefix.DeliveryAttempt),
        orderId: input.orderId,
        deliveryAgentId: input.attempt.deliveryAgentId,
        attemptNumber: attemptNumber!,
        outcome: 'delivered',
        notes: input.attempt.note ?? null,
        proofPhotos: input.attempt.proofPhotos ?? [],
        signatureUrl: input.attempt.signatureUrl ?? null,
      });
    }

    return { ...moved, attemptNumber };
  });
}
