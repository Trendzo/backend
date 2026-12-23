/**
 * Reads everything `computeOrderSettlement` needs, and decides which orders are payable.
 *
 * An order is payable when it is `closed` (the return window is over, so nothing about it can
 * still change by a customer action), was DELIVERED at/after the settlement cut-over (older
 * orders belong to the old selector and settle only through reconstruction), was closed by the
 * cut-off, and no payout has claimed it. The claim is `payout_orders.order_id` PRIMARY KEY, so
 * "no payout has claimed it" is also what the database enforces.
 */
import { and, eq, inArray, isNotNull, lte, notExists, sql } from 'drizzle-orm';
import {
  driverCashLedger,
  orderItems,
  orders,
  payoutOrders,
  refundLines,
  refunds,
} from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { readConfigNumber } from '@/shared/config/read.js';
import type { Executor } from '@/shared/db/executor.js';
import { platformConfig } from '@/db/schema/index.js';
import type { SettlementLine, SettlementOrder, SettlementRules } from './order-settlement.js';

const DEFAULT_COMMISSION_GST_RATE_BP = 1800;

/** Item outcomes that mean the customer did not keep (and so was not sold) the item. */
const NOT_SOLD_OUTCOMES = new Set([
  'pending_delivery',
  'at_door_returned',
  'at_door_refused',
  'store_accepted_return',
  'cancelled',
]);

export async function readSettlementRules(exec: Executor): Promise<SettlementRules> {
  return {
    commissionGstRateBp: await readConfigNumber(exec, 'gst_rate_bp', DEFAULT_COMMISSION_GST_RATE_BP),
  };
}

/** The instant before which delivered orders are never paid automatically. Fails closed. */
export async function readSettlementCutover(exec: Pick<Executor, 'select'>): Promise<Date> {
  const [row] = await exec
    .select({ value: platformConfig.value })
    .from(platformConfig)
    .where(eq(platformConfig.key, 'settlement_cutover_at'))
    .limit(1);
  const at = typeof row?.value === 'string' ? new Date(row.value) : null;
  if (!at || Number.isNaN(at.getTime())) {
    throw new AppError(
      409,
      ErrorCode.InvalidState,
      'Settlement cut-over is not configured (platform_config.settlement_cutover_at)',
    );
  }
  return at;
}

/**
 * THE payable predicate: closed by `cutoff`, delivered at/after the cut-over, claimed by no payout. A payout
 * run and the finance invariant checker (an order that stays payable long after it closed is an order nobody
 * paid) both read it, so "payable" has one definition.
 */
export function payableOrdersWhere(
  exec: Pick<Executor, 'select'>,
  input: { cutoff: Date; cutover: Date },
) {
  return and(
    eq(orders.status, 'closed'),
    isNotNull(orders.closedAt),
    lte(orders.closedAt, input.cutoff),
    sql`${orders.deliveredAt} >= ${input.cutover}`,
    notExists(exec.select({ one: sql`1` }).from(payoutOrders).where(eq(payoutOrders.orderId, orders.id))),
  );
}

/** Ids of the orders a payout for `storeId` may take now, oldest closed first. */
export async function findPayableOrderIds(
  exec: Executor,
  input: { storeId: string; cutoff: Date; cutover: Date },
): Promise<string[]> {
  const rows = await exec
    .select({ id: orders.id })
    .from(orders)
    .where(and(eq(orders.storeId, input.storeId), payableOrdersWhere(exec, input)))
    .orderBy(orders.closedAt, orders.id);
  return rows.map((r) => r.id);
}

/**
 * Delivered orders still inside their return window: not payable yet, but they will be.
 * Shown to the retailer as "coming" so the screen never promises what a run won't pay.
 */
export async function findAwaitingCloseOrderIds(
  exec: Executor,
  input: { storeId: string; cutover: Date },
): Promise<string[]> {
  const rows = await exec
    .select({ id: orders.id })
    .from(orders)
    .where(
      and(
        eq(orders.storeId, input.storeId),
        eq(orders.status, 'delivered'),
        sql`${orders.deliveredAt} >= ${input.cutover}`,
      ),
    )
    .orderBy(orders.deliveredAt, orders.id);
  return rows.map((r) => r.id);
}

export type LoadedSettlementOrder = { id: string; storeId: string; order: SettlementOrder };

export async function loadSettlementOrders(
  exec: Executor,
  orderIds: readonly string[],
): Promise<LoadedSettlementOrder[]> {
  if (orderIds.length === 0) return [];
  const ids = [...orderIds];

  const orderRows = await exec.select().from(orders).where(inArray(orders.id, ids));

  const itemRows = await exec
    .select({
      id: orderItems.id,
      orderId: orderItems.orderId,
      outcome: orderItems.outcome,
      lineSubtotalPaise: orderItems.lineSubtotalPaise,
      retailerPromoAllocPaise: orderItems.retailerPromoAllocPaise,
      platformPromoAllocPaise: orderItems.platformPromoAllocPaise,
      couponAllocPaise: orderItems.couponAllocPaise,
      pointsAllocPaise: orderItems.pointsAllocPaise,
      gstAllocPaise: orderItems.gstAllocPaise,
      retailerFundedAllocPaise: orderItems.retailerFundedAllocPaise,
      gstTopUpAllocPaise: orderItems.gstTopUpAllocPaise,
    })
    .from(orderItems)
    .where(inArray(orderItems.orderId, ids))
    .orderBy(orderItems.id);

  // A refund line is the refund system saying "the customer was paid back for this item".
  const refundedItemRows = await exec
    .select({ orderItemId: refundLines.orderItemId })
    .from(refundLines)
    .innerJoin(orderItems, eq(orderItems.id, refundLines.orderItemId))
    .where(inArray(orderItems.orderId, ids));
  const refundedItems = new Set(refundedItemRows.map((r) => r.orderItemId));

  // Succeeded refunds with no line: goodwill / issue refunds. Return refunds are already
  // accounted for by dropping their lines from what was sold.
  const nonReturnRefundRows = await exec
    .select({ orderId: refunds.orderId, total: sql<string>`sum(${refunds.totalRefundPaise})` })
    .from(refunds)
    .where(
      and(
        inArray(refunds.orderId, ids),
        eq(refunds.status, 'succeeded'),
        notExists(exec.select({ one: sql`1` }).from(refundLines).where(eq(refundLines.refundId, refunds.id))),
      ),
    )
    .groupBy(refunds.orderId);
  const nonReturnRefunds = new Map(nonReturnRefundRows.map((r) => [r.orderId, Number(r.total)]));

  // Cash is the store's when it was collected and no driver took it (the driver ledger is the
  // single record of driver-held cash; a retailer marking delivery by hand leaves no entry).
  const driverHeld = new Set(
    (
      await exec
        .select({ orderId: driverCashLedger.orderId })
        .from(driverCashLedger)
        .where(and(inArray(driverCashLedger.orderId, ids), eq(driverCashLedger.entryKind, 'collected')))
    ).flatMap((r) => (r.orderId ? [r.orderId] : [])),
  );

  // An order a payout already claimed keeps the TDS rule it was paid under.
  const tdsSnapshots = new Map(
    (
      await exec
        .select({ orderId: payoutOrders.orderId, rateBp: payoutOrders.tdsRateBpSnap, base: payoutOrders.tdsBaseSnap })
        .from(payoutOrders)
        .where(inArray(payoutOrders.orderId, ids))
    ).flatMap((r) => (r.base ? [[r.orderId, { rateBp: r.rateBp, base: r.base }] as const] : [])),
  );

  const linesByOrder = new Map<string, SettlementLine[]>();
  for (const it of itemRows) {
    const list = linesByOrder.get(it.orderId) ?? [];
    list.push({
      lineSubtotalPaise: it.lineSubtotalPaise,
      discountAllocPaise:
        it.retailerPromoAllocPaise + it.platformPromoAllocPaise + it.couponAllocPaise + it.pointsAllocPaise,
      gstAllocPaise: it.gstAllocPaise,
      retailerFundedAllocPaise: it.retailerFundedAllocPaise,
      gstTopUpAllocPaise: it.gstTopUpAllocPaise,
      sold: !refundedItems.has(it.id) && !NOT_SOLD_OUTCOMES.has(it.outcome),
    });
    linesByOrder.set(it.orderId, list);
  }

  return orderRows.map((o) => ({
    id: o.id,
    storeId: o.storeId,
    order: {
      itemsSubtotalPaise: o.itemsSubtotalPaise,
      retailerPromoPaise: o.retailerPromoPaise,
      platformPromoPaise: o.platformPromoPaise,
      couponPaise: o.couponPaise,
      pointsRedeemedPaise: o.pointsRedeemedPaise,
      taxPaise: o.taxPaise,
      deliveryFeePaise: o.deliveryFeePaise,
      handlingFeePaise: o.handlingFeePaise,
      convenienceFeePaise: o.convenienceFeePaise,
      grandTotalPaise: o.grandTotalPaise,
      moneyRulesVersion: o.moneyRulesVersion,
      retailerFundedDiscountPaise: o.retailerFundedDiscountPaise,
      platformFeeBpSnap: o.platformFeeBpSnap,
      platformFeeOverridePaise: o.platformFeeOverridePaise,
      tcsRateBpSnap: o.tcsRateBpSnap,
      tds: tdsSnapshots.get(o.id),
      storeCashHeldPaise:
        o.paymentMethod === 'cod' && !driverHeld.has(o.id) ? o.codCollectedPaise : 0,
      lines: linesByOrder.get(o.id) ?? [],
      nonReturnRefundsPaise: nonReturnRefunds.get(o.id) ?? 0,
    },
  }));
}
