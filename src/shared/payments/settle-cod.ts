/**
 * COD payment truth. COD payments are born `pending` at placement (no cash exists
 * yet) and only become `succeeded` when the cash is physically collected — at the
 * door (driver/retailer/admin deliver) or at the counter (pickup handover). A COD
 * order that dies before collection (cancel / full return) flips its pending
 * payment to `failed` so reconciliation never mistakes it for awaiting-capture.
 *
 * Collection is settled by the order funnel INSIDE the delivery transaction
 * (`settleCodOnDelivery`, called from `applyTransition`), so "delivered" and "the cash is
 * recorded" are one atomic fact; there is no separate call for a controller to forget or to
 * swallow the failure of.
 *
 * No gateway exists — refs are synthesized (`COD-…` door, `COUNTER-…` pickup),
 * matching the simulated-tender pattern used across the codebase.
 */
import { and, desc, eq, inArray } from 'drizzle-orm';
import { driverCashLedger, orders, payments } from '@/db/schema/index.js';
import type { DbOrTx, Executor, Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import type { ActorType } from '@/shared/orders/state-machine.js';

/** What the person completing the delivery reports about the cash. */
export type DeliveryCash = {
  /** Cash actually handed over, in paise. Omit to mean "exactly the amount due". */
  collectedPaise?: number | undefined;
  /** Why less than the due amount was collected. Required when `collectedPaise` < due. */
  shortfallReason?: string | undefined;
};

export type CodSettlement = {
  paymentId: string;
  gatewayRef: string;
  duePaise: number;
  collectedPaise: number;
  /** due − collected (0 when the full amount was taken). */
  shortfallPaise: number;
};

const MIN_REASON_LENGTH = 3;

/** Synthesised gateway reference for cash: `COUNTER-…` at a pickup counter, `COD-…` at the door. */
export function codGatewayRef(paymentId: string, deliveryMethod: string): string {
  const prefix = deliveryMethod === 'pickup' ? 'COUNTER' : 'COD';
  return `${prefix}-${paymentId.slice(4, 16)}`;
}

/**
 * The cash currently due per order: the amount of its latest PENDING payment (grand total less
 * whatever the wallet covered, however that was split). This is the same row `settleCodOnDelivery`
 * settles against, so what the driver app is told to collect is, by construction, what the server
 * will accept. Orders with nothing pending (prepaid, wallet-covered, already settled) are absent.
 */
export async function loadCodDue(exec: Executor, orderIds: string[]): Promise<Map<string, number>> {
  const due = new Map<string, number>();
  if (orderIds.length === 0) return due;
  const rows = await exec
    .select({ orderId: payments.orderId, amountPaise: payments.amountPaise })
    .from(payments)
    .where(and(inArray(payments.orderId, orderIds), eq(payments.status, 'pending')))
    .orderBy(desc(payments.initiatedAt));
  for (const r of rows) if (!due.has(r.orderId)) due.set(r.orderId, r.amountPaise);
  return due;
}

const invalid = (message: string) => new AppError(422, ErrorCode.CodCollectionInvalid, message);

/**
 * Settle the order's pending COD payment against the cash reported at delivery. Runs inside the
 * delivery transaction, with the order row already locked.
 *
 *  - due = the pending payment's amount (grand total minus whatever the wallet covered).
 *  - collected defaults to due. 0 is refused: if the customer did not pay, the order is not
 *    delivered — it goes through the undelivered flow. More than due is refused.
 *  - Less than due is a SHORTFALL: only when a driver holds the cash (the platform can chase
 *    the gap with the driver), only with a reason. The payment is recorded at what was really
 *    collected, so a later refund can never hand back money that was never taken; the ledger
 *    gets the actual cash as `collected` and the gap as a flagged `shortfall`.
 *  - A store collecting at its own counter or door must hand in exactly the amount due: its
 *    cash is netted off its payout, so a self-reported lower figure would overpay it.
 *
 * Returns null when there is nothing to settle (prepaid, wallet-covered, already settled).
 */
export async function settleCodOnDelivery(
  tx: Tx,
  order: {
    id: string;
    paymentMethod: string;
    deliveryMethod: string;
    assignedAgentId: string | null;
  },
  actorType: ActorType,
  cash: DeliveryCash | undefined,
): Promise<CodSettlement | null> {
  const reported = cash?.collectedPaise;

  const [pending] =
    order.paymentMethod === 'cod'
      ? await tx
          .select()
          .from(payments)
          .where(and(eq(payments.orderId, order.id), eq(payments.status, 'pending')))
          .orderBy(desc(payments.initiatedAt))
          .limit(1)
          .for('update')
      : [];

  if (!pending) {
    // Prepaid, wallet-covered (born succeeded at 0) or already settled: no cash can be due.
    if (reported !== undefined && reported > 0) {
      throw invalid('No cash is due on this order, so no collected amount may be reported');
    }
    return null;
  }

  const duePaise = pending.amountPaise;
  const collectedPaise = reported ?? duePaise;
  if (collectedPaise <= 0) {
    throw invalid(
      'Cash must be collected to complete a COD delivery. If the customer did not pay, mark the order undelivered.',
    );
  }
  if (collectedPaise > duePaise) {
    throw invalid(`Collected amount ${collectedPaise} exceeds the amount due ${duePaise}`);
  }

  const shortfallPaise = duePaise - collectedPaise;
  const reason = cash?.shortfallReason?.trim() ?? '';
  if (shortfallPaise > 0) {
    const driverHoldsCash =
      order.assignedAgentId !== null && (actorType === 'delivery_agent' || actorType === 'admin');
    if (!driverHoldsCash) {
      throw invalid('Cash collected by the store must equal the amount due');
    }
    if (reason.length < MIN_REASON_LENGTH) {
      throw new AppError(
        422,
        ErrorCode.CodShortfallReasonRequired,
        'A reason is required when less than the amount due was collected',
      );
    }
  }

  const gatewayRef = codGatewayRef(pending.id, order.deliveryMethod);

  const [flipped] = await tx
    .update(payments)
    .set({ status: 'succeeded', settledAt: new Date(), gatewayRef, amountPaise: collectedPaise })
    .where(and(eq(payments.id, pending.id), eq(payments.status, 'pending')))
    .returning({ id: payments.id });
  if (!flipped) {
    // The row is locked and was just read as pending inside this transaction.
    throw AppError.internal(`COD payment ${pending.id} changed while being settled`);
  }
  await tx.update(orders).set({ codCollectedPaise: collectedPaise }).where(eq(orders.id, order.id));

  // Cash landed in a DRIVER's hands → append the ledger entries (store-handled COD — counter
  // pickup / external courier — has no driver liability, so none). Exactly-once: delivery is a
  // compare-and-swap, and the partial unique indexes are the backstop.
  if (order.assignedAgentId) {
    await tx.insert(driverCashLedger).values({
      id: newId(IdPrefix.DriverCashLedger),
      driverId: order.assignedAgentId,
      entryKind: 'collected',
      amountPaise: collectedPaise,
      orderId: order.id,
    });
    if (shortfallPaise > 0) {
      await tx.insert(driverCashLedger).values({
        id: newId(IdPrefix.DriverCashLedger),
        driverId: order.assignedAgentId,
        entryKind: 'shortfall',
        amountPaise: shortfallPaise,
        orderId: order.id,
        note: reason,
      });
    }
  }

  return { paymentId: pending.id, gatewayRef, duePaise, collectedPaise, shortfallPaise };
}

/**
 * Fail every still-pending payment on an order that is being cancelled / fully
 * returned. Satisfies the `payments_settled_status_guard` CHECK (failed rows must
 * carry settledAt). `superseded` rows are untouched.
 */
export async function failPendingPaymentsOnCancel(
  database: DbOrTx,
  orderId: string,
  failureCode = 'order_cancelled',
): Promise<number> {
  const rows = await database
    .update(payments)
    .set({
      status: 'failed',
      settledAt: new Date(),
      failureCode,
      failureMessage: 'Order cancelled before capture',
    })
    .where(and(eq(payments.orderId, orderId), eq(payments.status, 'pending')))
    .returning({ id: payments.id });
  return rows.length;
}
