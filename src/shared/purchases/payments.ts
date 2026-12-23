/**
 * Money paid to a supplier (or refunded by one), allocated to bills. Lock order everywhere: the day session
 * (only when the drawer is involved), then bills in id order.
 */
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import {
  purchaseBills,
  purchaseReturns,
  supplierPaymentAllocations,
  supplierPayments,
} from '@/db/schema/index.js';
import type { Executor, Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { moveDrawerCash } from '@/shared/pos/drawer.js';
import { istDate } from '@/shared/time/ist.js';

export type PaymentInput = {
  supplierId?: string | null | undefined;
  direction: 'out' | 'in';
  amountPaise: number;
  method: 'cash' | 'upi' | 'bank' | 'cheque';
  fromDrawer: boolean;
  reference?: string | null | undefined;
  paidDate: string;
  expenseBillId?: string | undefined;
  clientKey?: string | undefined;
  allocations?: Array<{ billId: string; amountPaise: number }> | undefined;
};

/** What is still owed on each of these bills: payable, less returns, less payments allocated. */
export async function outstandingOf(exec: Executor, billIds: string[]): Promise<Map<string, number>> {
  if (billIds.length === 0) return new Map();
  const bills = await exec.select().from(purchaseBills).where(inArray(purchaseBills.id, billIds));
  const returned = await exec
    .select({ billId: purchaseReturns.billId, total: sql<number>`sum(${purchaseReturns.payableReductionPaise})::bigint` })
    .from(purchaseReturns)
    .where(inArray(purchaseReturns.billId, billIds))
    .groupBy(purchaseReturns.billId);
  const paid = await exec
    .select({ billId: supplierPaymentAllocations.billId, total: sql<number>`sum(${supplierPaymentAllocations.amountPaise})::bigint` })
    .from(supplierPaymentAllocations)
    .where(inArray(supplierPaymentAllocations.billId, billIds))
    .groupBy(supplierPaymentAllocations.billId);
  const of = (rows: Array<{ billId: string; total: number }>, id: string) =>
    Number(rows.find((r) => r.billId === id)?.total ?? 0);
  return new Map(bills.map((b) => [b.id, b.payablePaise - of(returned, b.id) - of(paid, b.id)]));
}

async function moveForPayment(
  tx: Tx,
  input: { storeId: string; actorId: string; direction: 'out' | 'in'; amountPaise: number; paymentId: string; note?: string },
) {
  await moveDrawerCash(tx, {
    storeId: input.storeId,
    actorId: input.actorId,
    direction: input.direction,
    amountPaise: input.amountPaise,
    reason: 'supplier_payment',
    refKind: 'supplier_payment',
    refId: input.paymentId,
    note: input.note,
  });
}

export async function recordPayment(tx: Tx, input: PaymentInput & { storeId: string; actorId: string }) {
  if (input.clientKey) {
    const [replay] = await tx
      .select()
      .from(supplierPayments)
      .where(and(eq(supplierPayments.storeId, input.storeId), eq(supplierPayments.clientKey, input.clientKey)));
    if (replay) {
      if (replay.amountPaise !== input.amountPaise || replay.direction !== input.direction) {
        throw new AppError(409, ErrorCode.IdempotencyConflict, 'This request key was used for a different payment');
      }
      return replay;
    }
  }
  const today = istDate(new Date());
  if (input.paidDate > today) throw AppError.validation('The payment date is in the future');
  if (input.fromDrawer && input.method !== 'cash') throw AppError.validation('Only cash comes out of the drawer');
  if (input.fromDrawer && input.paidDate !== today) {
    throw AppError.validation("Cash from the drawer is dated today: it is counted in today's day close");
  }
  const allocations = input.allocations ?? [];
  if (input.direction === 'in' && allocations.length > 0) {
    throw AppError.validation('A refund from a supplier is not allocated to bills');
  }
  if (allocations.reduce((n, a) => n + a.amountPaise, 0) > input.amountPaise) {
    throw AppError.validation('The bills add up to more than the payment');
  }

  const id = newId(IdPrefix.SupplierPayment);
  if (input.fromDrawer) await moveForPayment(tx, { ...input, paymentId: id });

  if (allocations.length > 0) {
    const ids = allocations.map((a) => a.billId);
    const bills = await tx
      .select()
      .from(purchaseBills)
      .where(and(eq(purchaseBills.storeId, input.storeId), inArray(purchaseBills.id, ids)))
      .orderBy(asc(purchaseBills.id))
      .for('update');
    if (bills.length !== ids.length) throw new AppError(404, ErrorCode.NotFound, 'Purchase bill not found');
    const owed = await outstandingOf(tx, ids);
    for (const a of allocations) {
      const bill = bills.find((b) => b.id === a.billId)!;
      if (bill.status !== 'posted' || bill.supplierId !== (input.supplierId ?? null)) {
        throw new AppError(409, ErrorCode.InvalidState, 'Pay only posted bills of this supplier');
      }
      if (a.amountPaise > owed.get(a.billId)!) {
        throw AppError.validation(`Only ${(owed.get(a.billId)! / 100).toFixed(2)} is still owed on bill ${bill.supplierBillNo ?? bill.id}`);
      }
    }
  }

  const [payment] = await tx
    .insert(supplierPayments)
    .values({
      id,
      storeId: input.storeId,
      supplierId: input.supplierId ?? null,
      direction: input.direction,
      amountPaise: input.amountPaise,
      method: input.method,
      fromDrawer: input.fromDrawer,
      reference: input.reference ?? null,
      paidDate: input.paidDate,
      expenseBillId: input.expenseBillId ?? null,
      clientKey: input.clientKey ?? null,
      createdBy: input.actorId,
    })
    .returning();
  if (allocations.length > 0) {
    await tx
      .insert(supplierPaymentAllocations)
      .values(allocations.map((a) => ({ ...a, paymentId: id, storeId: input.storeId })));
  }
  return payment!;
}

/** Undo a payment: its bills are owed again, and drawer cash is put back on today's open day. */
export async function voidPayment(tx: Tx, input: { storeId: string; actorId: string; paymentId: string; reason: string }) {
  const [payment] = await tx
    .select()
    .from(supplierPayments)
    .where(and(eq(supplierPayments.id, input.paymentId), eq(supplierPayments.storeId, input.storeId)))
    .for('update');
  if (!payment) throw new AppError(404, ErrorCode.NotFound, 'Payment not found');
  if (payment.voidedAt) throw new AppError(409, ErrorCode.InvalidState, 'This payment is already voided');
  if (payment.fromDrawer) {
    await moveForPayment(tx, {
      storeId: input.storeId,
      actorId: input.actorId,
      direction: payment.direction === 'out' ? 'in' : 'out',
      amountPaise: payment.amountPaise,
      paymentId: payment.id,
      note: `Void: ${input.reason}`,
    });
  }
  await tx.delete(supplierPaymentAllocations).where(eq(supplierPaymentAllocations.paymentId, payment.id));
  const [voided] = await tx
    .update(supplierPayments)
    .set({ voidedAt: sql`now()`, voidedBy: input.actorId, voidReason: input.reason })
    .where(eq(supplierPayments.id, payment.id))
    .returning();
  return voided!;
}

/**
 * A return lowered what a bill is owed. Money already paid beyond that becomes an advance with the supplier:
 * the newest allocations are released first. The caller holds the bill's lock.
 */
export async function releaseExcess(tx: Tx, billId: string): Promise<void> {
  let excess = -((await outstandingOf(tx, [billId])).get(billId) ?? 0);
  if (excess <= 0) return;
  const allocations = await tx
    .select({
      paymentId: supplierPaymentAllocations.paymentId,
      amountPaise: supplierPaymentAllocations.amountPaise,
    })
    .from(supplierPaymentAllocations)
    .innerJoin(supplierPayments, eq(supplierPayments.id, supplierPaymentAllocations.paymentId))
    .where(eq(supplierPaymentAllocations.billId, billId))
    .orderBy(sql`${supplierPayments.createdAt} DESC`);
  for (const a of allocations) {
    if (excess <= 0) break;
    const where = and(
      eq(supplierPaymentAllocations.billId, billId),
      eq(supplierPaymentAllocations.paymentId, a.paymentId),
    );
    if (a.amountPaise <= excess) await tx.delete(supplierPaymentAllocations).where(where);
    else await tx.update(supplierPaymentAllocations).set({ amountPaise: a.amountPaise - excess }).where(where);
    excess -= a.amountPaise;
  }
}
