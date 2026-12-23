/**
 * Single funnel for every order status mutation, in ONE transaction:
 *
 *   lock the order row → validate against the state machine → compare-and-swap the status
 *   → stamp the timestamp column → item outcomes → (on delivery) COD cash settlement → audit
 *   row → group roll-up → (on delivery) driver earnings + the post-delivery outbox jobs.
 *
 * The row lock is what makes concurrent callers safe: capture-confirm racing the abandonment
 * sweep, two accepts, a replayed delivery. Exactly one wins; every other sees the committed
 * status and gets a 409. Nothing here talks to the network or a third party — post-commit work
 * (invoices, loyalty) is queued on the outbox in the SAME transaction, so it exists if and only
 * if the transition does, and a failure in it can never roll back a delivery.
 */
import { and, eq } from 'drizzle-orm';
import { orderItems, orders, orderTransitions } from '@/db/schema/index.js';
import { casStatus } from '@/shared/db/cas.js';
import { inTransaction, type DbOrTx, type Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { MoneyJobKind } from '@/shared/jobs/kinds.js';
import { enqueueJob } from '@/shared/jobs/outbox.js';
import { assertCapturedBeforeConfirm } from '@/shared/payments/payment-truth.js';
import { settleCodOnDelivery, type DeliveryCash } from '@/shared/payments/settle-cod.js';
import { recordDriverEarnings } from './driver-earnings.js';
import { recomputeGroupStatus } from './rollup.js';
import { assertTransition, type ActorType, type OrderStatus } from './state-machine.js';

export type TransitionInput = {
  orderId: string;
  toStatus: OrderStatus;
  actorType: ActorType;
  /** Polymorphic actor id. 'system' literal when actorType='system'. */
  actorId: string;
  reason?: string;
  metadata?: Record<string, unknown>;
  /**
   * Cash reported at a `→ delivered` move. Omit it and a COD order settles for exactly the amount
   * due (the right answer for every path where the full cash is taken). Only a driver-delivered
   * order may report less, and then with a reason. Ignored on every other transition.
   */
  delivery?: DeliveryCash;
};

export type TransitionResult = {
  orderId: string;
  fromStatus: OrderStatus;
  toStatus: OrderStatus;
  transitionId: string;
};

/**
 * Apply a transition inside the caller's open transaction. Use this when the status move is
 * one step of a larger atomic operation (cancel = move + release + refund); everyone else
 * calls `transitionOrder`, which opens the transaction.
 *
 * Throws 404 if the order is unknown, 409 `InvalidState` if the actor cannot move it from its
 * CURRENT (locked, committed) status to the target.
 */
export async function applyTransition(tx: Tx, input: TransitionInput): Promise<TransitionResult> {
  const [order] = await tx
    .select({
      id: orders.id,
      status: orders.status,
      groupId: orders.groupId,
      assignedAgentId: orders.assignedAgentId,
      deliveryMethod: orders.deliveryMethod,
      paymentMethod: orders.paymentMethod,
    })
    .from(orders)
    .where(eq(orders.id, input.orderId))
    .for('update');
  if (!order) {
    throw new AppError(404, ErrorCode.NotFound, `Order ${input.orderId} not found`);
  }
  const from = order.status as OrderStatus;
  try {
    assertTransition(from, input.toStatus, input.actorType);
  } catch {
    throw new AppError(
      409,
      ErrorCode.InvalidState,
      `Cannot transition order ${input.orderId} from '${from}' to '${input.toStatus}' as ${input.actorType}`,
    );
  }

  /**
   * Money invariant, enforced at the single funnel every status mutation passes
   * through: an order is only ever confirmed once a captured payment covers it.
   *
   * This lives here rather than in the two callers because the whole class of bug it
   * prevents — advancing on a gateway EVENT instead of a settled ROW — was possible
   * precisely because no central place could ask the question.
   */
  if (input.toStatus === 'confirmed') {
    await assertCapturedBeforeConfirm(tx, input.orderId);
  }

  // Write the new status + the matching timestamp column. The row is already locked, so the
  // compare-and-swap cannot lose; it is kept so the invariant "status only ever moves from the
  // value we validated" holds by construction, not by the lock staying in place above it.
  const now = new Date();
  const update: Partial<typeof orders.$inferInsert> = { status: input.toStatus };
  if (input.toStatus === 'accepted') update.acceptedAt = now;
  if (input.toStatus === 'packed') update.packedAt = now;
  if (input.toStatus === 'delivered') update.deliveredAt = now;
  if (input.toStatus === 'closed') update.closedAt = now;
  if (input.toStatus === 'returning_to_store') update.returningToStoreAt = now;
  await casStatus(tx, orders, input.orderId, from, update);

  /**
   * Delivery is where an item's outcome becomes true. Nothing else stamped it, so a
   * delivered standard order's items sat at 'pending_delivery' forever — which is the
   * only reason that value had to be treated as returnable. Door visits set their own
   * outcomes before transitioning, and the predicate leaves those alone.
   */
  if (input.toStatus === 'delivered') {
    await tx
      .update(orderItems)
      .set({ outcome: 'delivered_kept' })
      .where(
        and(eq(orderItems.orderId, input.orderId), eq(orderItems.outcome, 'pending_delivery')),
      );
  }

  // Delivery is also where COD cash becomes real. Settling it here, in the same transaction, is what
  // makes "delivered" and "the cash is recorded" one fact; a rejected collection (0, over, or a
  // short amount with no reason) throws and the whole delivery rolls back.
  const cod =
    input.toStatus === 'delivered'
      ? await settleCodOnDelivery(tx, order, input.actorType, input.delivery)
      : null;

  const transitionId = newId(IdPrefix.OrderTransition);
  await tx.insert(orderTransitions).values({
    id: transitionId,
    orderId: input.orderId,
    fromStatus: from,
    toStatus: input.toStatus,
    actorType: input.actorType,
    actorId: input.actorId,
    reason: input.reason ?? null,
    metadata: cod
      ? {
          ...(input.metadata ?? {}),
          cod: {
            duePaise: cod.duePaise,
            collectedPaise: cod.collectedPaise,
            shortfallPaise: cod.shortfallPaise,
          },
        }
      : (input.metadata ?? null),
    at: now,
  });

  await recomputeGroupStatus(tx, order.groupId);

  if (input.toStatus === 'delivered') {
    // Driver payout — recorded HERE (the single delivered funnel) so EVERY completion
    // path pays the assigned driver: standard deliver, door close (driver / auto /
    // retailer / admin), and the system try-on expiry sweep. DB-only and idempotent via the
    // driver_earnings per-order partial unique index, so it rides the delivery transaction;
    // never pass reversePickupId here so a reverse-pickup leg on the same order can coexist.
    if (order.assignedAgentId) {
      await recordDriverEarnings(tx, {
        orderId: input.orderId,
        driverId: order.assignedAgentId,
        deliveryMethod: order.deliveryMethod,
      });
    }

    // Everything that follows delivery but must never block or undo it: the loyalty grant, the
    // consumer tax invoice (§17). Queued here, atomic with the delivery; run by the outbox worker
    // with retry, backoff and a dead-letter. (The commission invoice is per payout: see payout completion.)
    for (const kind of [MoneyJobKind.OrderLoyaltyGrant, MoneyJobKind.OrderTaxInvoice]) {
      await enqueueJob(tx, { kind, subjectId: input.orderId });
    }
    // A short COD collection is money ops must chase: the ledger row is the durable flag, this
    // is the page to the admins.
    if (cod && cod.shortfallPaise > 0) {
      await enqueueJob(tx, {
        kind: MoneyJobKind.OrderCodShortfall,
        subjectId: input.orderId,
        payload: { shortfallPaise: cod.shortfallPaise, duePaise: cod.duePaise },
      });
    }
  }

  // A closed order is kept revenue: the point at which a referral it completes is paid.
  if (input.toStatus === 'closed') {
    await enqueueJob(tx, { kind: MoneyJobKind.OrderReferralReward, subjectId: input.orderId });
  }

  return { orderId: input.orderId, fromStatus: from, toStatus: input.toStatus, transitionId };
}

/**
 * Apply a transition atomically. Pass the pool, or a transaction to make the move one step of
 * the caller's own atomic operation (it then runs as a savepoint).
 */
export async function transitionOrder(
  database: DbOrTx,
  input: TransitionInput,
): Promise<TransitionResult> {
  return inTransaction(database, (tx) => applyTransition(tx, input));
}

/**
 * Append-only transition log row WITHOUT changing the status. Useful for "cancel
 * requested" markers and other annotations the audit trail benefits from.
 */
export async function logTransitionMarker(
  database: DbOrTx,
  input: TransitionInput,
): Promise<{ transitionId: string }> {
  const order = await database.query.orders.findFirst({
    where: eq(orders.id, input.orderId),
    columns: { id: true, status: true },
  });
  if (!order) {
    throw new AppError(404, ErrorCode.NotFound, `Order ${input.orderId} not found`);
  }
  const transitionId = newId(IdPrefix.OrderTransition);
  await database.insert(orderTransitions).values({
    id: transitionId,
    orderId: input.orderId,
    fromStatus: order.status as OrderStatus,
    toStatus: input.toStatus,
    actorType: input.actorType,
    actorId: input.actorId,
    reason: input.reason ?? null,
    metadata: input.metadata ?? null,
    at: new Date(),
  });
  return { transitionId };
}
