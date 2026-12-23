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
  suppliers,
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
  allocations?: Allocation[] | undefined;
};

export type Allocation = { billId: string; amountPaise: number };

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

/*
 * Lock order for everything here: day session, supplier, bills by id, payment. The supplier lock serialises
 * whatever can spend an advance.
 */
const lockSupplier = (tx: Tx, supplierId: string) =>
  tx.select({ id: suppliers.id }).from(suppliers).where(eq(suppliers.id, supplierId)).for('update');

/** Money paid ahead and neither set against a bill nor handed back. */
async function advanceHeld(tx: Tx, storeId: string, supplierId: string): Promise<number> {
  const res = await tx.execute(sql`
    SELECT coalesce(sum(CASE WHEN p.direction = 'out'
             THEN p.amount_paise - coalesce((SELECT sum(amount_paise) FROM supplier_payment_allocations a WHERE a.payment_id = p.id), 0)
             ELSE -p.amount_paise END), 0)::bigint AS advance
    FROM supplier_payments p
    WHERE p.store_id = ${storeId} AND p.supplier_id = ${supplierId} AND p.voided_at IS NULL`);
  return Number((res.rows[0] as { advance: string }).advance);
}

/** Money paid ahead cannot be both handed back and set against a bill. */
async function assertAdvanceCovered(tx: Tx, storeId: string, supplierId: string) {
  if ((await advanceHeld(tx, storeId, supplierId)) < 0) {
    throw new AppError(409, ErrorCode.InvalidState, 'That is more than the advance held with this supplier');
  }
}

/** Lock the bills and check each can take this much. Call after any allocation being replaced is removed. */
async function assertPayable(tx: Tx, storeId: string, supplierId: string | null, allocations: Allocation[]) {
  if (allocations.length === 0) return;
  const ids = allocations.map((a) => a.billId);
  const bills = await tx
    .select()
    .from(purchaseBills)
    .where(and(eq(purchaseBills.storeId, storeId), inArray(purchaseBills.id, ids)))
    .orderBy(asc(purchaseBills.id))
    .for('update');
  if (bills.length !== ids.length) throw new AppError(404, ErrorCode.NotFound, 'Purchase bill not found');
  const owed = await outstandingOf(tx, ids);
  for (const a of allocations) {
    const bill = bills.find((b) => b.id === a.billId)!;
    if (bill.status !== 'posted' || bill.supplierId !== supplierId) {
      throw new AppError(409, ErrorCode.InvalidState, 'Pay only posted bills of this supplier');
    }
    if (a.amountPaise > owed.get(a.billId)!) {
      throw AppError.validation(`Only ${(owed.get(a.billId)! / 100).toFixed(2)} is still owed on bill ${bill.supplierBillNo ?? bill.id}`);
    }
  }
}

const assertWithin = (allocations: Allocation[], amountPaise: number) => {
  if (allocations.reduce((n, a) => n + a.amountPaise, 0) > amountPaise) {
    throw AppError.validation('The bills add up to more than the payment');
  }
};

/**
 * The supplier's unpaid bills, oldest due first, filled until the money runs out. Call under the supplier lock;
 * the bills are locked in id order before their balances are read.
 */
async function oldestFirst(tx: Tx, storeId: string, supplierId: string, amountPaise: number): Promise<Allocation[]> {
  const bills = await tx
    .select({ id: purchaseBills.id, dueDate: purchaseBills.dueDate, billDate: purchaseBills.billDate })
    .from(purchaseBills)
    .where(and(eq(purchaseBills.storeId, storeId), eq(purchaseBills.supplierId, supplierId), eq(purchaseBills.status, 'posted')))
    .orderBy(asc(purchaseBills.id))
    .for('update');
  const owed = await outstandingOf(tx, bills.map((b) => b.id));
  const byAge = [...bills].sort((a, b) =>
    `${a.dueDate ?? a.billDate}${a.billDate}`.localeCompare(`${b.dueDate ?? b.billDate}${b.billDate}`),
  );
  let left = amountPaise;
  return byAge.flatMap((b) => {
    const share = Math.min(left, owed.get(b.id)!);
    left -= Math.max(share, 0);
    return share > 0 ? [{ billId: b.id, amountPaise: share }] : [];
  });
}

/** What is already set, plus as much of the unused money as the unpaid bills and the advance allow. */
async function topUp(
  tx: Tx,
  storeId: string,
  payment: { supplierId: string | null; amountPaise: number },
  current: Allocation[],
): Promise<Allocation[]> {
  const unused = payment.amountPaise - current.reduce((n, a) => n + a.amountPaise, 0);
  const spare = Math.min(unused, await advanceHeld(tx, storeId, payment.supplierId!));
  const merged = new Map(current.map((a) => [a.billId, a.amountPaise]));
  for (const a of await oldestFirst(tx, storeId, payment.supplierId!, Math.max(spare, 0))) {
    merged.set(a.billId, (merged.get(a.billId) ?? 0) + a.amountPaise);
  }
  return [...merged].map(([billId, amountPaise]) => ({ billId, amountPaise }));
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
      return { payment: replay, replayed: true };
    }
  }
  const today = istDate(new Date());
  if (input.paidDate > today) throw AppError.validation('The payment date is in the future');
  if (input.fromDrawer && input.method !== 'cash') throw AppError.validation('Only cash comes out of the drawer');
  if (input.fromDrawer && input.paidDate !== today) {
    throw AppError.validation("Cash from the drawer is dated today: it is counted in today's day close");
  }
  if (input.direction === 'in' && input.allocations?.length) {
    throw AppError.validation('A refund from a supplier is not allocated to bills');
  }
  assertWithin(input.allocations ?? [], input.amountPaise);

  const id = newId(IdPrefix.SupplierPayment);
  if (input.fromDrawer) await moveForPayment(tx, { ...input, paymentId: id });
  if (input.supplierId) await lockSupplier(tx, input.supplierId);
  // No list means "pay what is due, oldest first"; an empty one means the whole amount is an advance.
  const allocations =
    input.allocations ??
    (input.direction === 'out' && input.supplierId
      ? await oldestFirst(tx, input.storeId, input.supplierId, input.amountPaise)
      : []);
  await assertPayable(tx, input.storeId, input.supplierId ?? null, allocations);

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
  if (input.direction === 'in' && input.supplierId) await assertAdvanceCovered(tx, input.storeId, input.supplierId);
  return { payment: payment!, replayed: false };
}

async function findPayment(exec: Executor, storeId: string, paymentId: string) {
  const [payment] = await exec
    .select()
    .from(supplierPayments)
    .where(and(eq(supplierPayments.id, paymentId), eq(supplierPayments.storeId, storeId)));
  if (!payment) throw new AppError(404, ErrorCode.NotFound, 'Payment not found');
  if (payment.voidedAt) throw new AppError(409, ErrorCode.InvalidState, 'This payment is voided');
  return payment;
}

const allocatedBills = (exec: Executor, paymentId: string) =>
  exec
    .select({ billId: supplierPaymentAllocations.billId, amountPaise: supplierPaymentAllocations.amountPaise })
    .from(supplierPaymentAllocations)
    .where(eq(supplierPaymentAllocations.paymentId, paymentId));

const lockBills = async (tx: Tx, ids: string[]) => {
  if (ids.length === 0) return;
  await tx
    .select({ id: purchaseBills.id })
    .from(purchaseBills)
    .where(inArray(purchaseBills.id, ids))
    .orderBy(asc(purchaseBills.id))
    .for('update');
};

const lockPayment = async (tx: Tx, storeId: string, paymentId: string) => {
  await tx.select({ id: supplierPayments.id }).from(supplierPayments).where(eq(supplierPayments.id, paymentId)).for('update');
  return findPayment(tx, storeId, paymentId);
};

/** Undo a payment: its bills are owed again, and drawer cash is put back on today's open day. */
export async function voidPayment(
  tx: Tx,
  input: { storeId: string; actorId: string; paymentId: string; reason: string; withExpense?: boolean },
) {
  const found = await findPayment(tx, input.storeId, input.paymentId);
  // With no supplier to owe, the expense itself is what was entered: undo that.
  if (found.expenseBillId && !found.supplierId && !input.withExpense) {
    throw new AppError(409, ErrorCode.InvalidState, 'This paid an expense: void the expense instead');
  }
  if (found.fromDrawer) {
    await moveForPayment(tx, {
      storeId: input.storeId,
      actorId: input.actorId,
      direction: found.direction === 'out' ? 'in' : 'out',
      amountPaise: found.amountPaise,
      paymentId: found.id,
      note: `Void: ${input.reason}`,
    });
  }
  if (found.supplierId) await lockSupplier(tx, found.supplierId);
  await lockBills(tx, (await allocatedBills(tx, found.id)).map((a) => a.billId));
  const payment = await lockPayment(tx, input.storeId, found.id);
  await tx.delete(supplierPaymentAllocations).where(eq(supplierPaymentAllocations.paymentId, payment.id));
  const [voided] = await tx
    .update(supplierPayments)
    .set({ voidedAt: sql`now()`, voidedBy: input.actorId, voidReason: input.reason })
    .where(eq(supplierPayments.id, payment.id))
    .returning();
  if (payment.supplierId && payment.direction === 'out') {
    await assertAdvanceCovered(tx, input.storeId, payment.supplierId);
  }
  return voided!;
}

/**
 * Set what a payment is allocated to, as a whole: how an advance settles a later bill, and how a wrong
 * allocation is corrected. Sending the same list again changes nothing.
 */
export async function setAllocations(
  tx: Tx,
  /** No list: keep what is set and apply the rest of this payment to the oldest due bills. */
  input: { storeId: string; paymentId: string; allocations?: Allocation[] | undefined },
) {
  const found = await findPayment(tx, input.storeId, input.paymentId);
  if (found.direction !== 'out' || !found.supplierId || found.expenseBillId) {
    throw new AppError(409, ErrorCode.InvalidState, 'Only a payment made to a supplier can be allocated');
  }
  await lockSupplier(tx, found.supplierId);
  const current = await allocatedBills(tx, found.id);
  const allocations = input.allocations ?? (await topUp(tx, input.storeId, found, current));
  assertWithin(allocations, found.amountPaise);
  await lockBills(tx, [...new Set([...current, ...allocations].map((a) => a.billId))]);
  const payment = await lockPayment(tx, input.storeId, found.id);
  await tx.delete(supplierPaymentAllocations).where(eq(supplierPaymentAllocations.paymentId, payment.id));
  await assertPayable(tx, input.storeId, payment.supplierId, allocations);
  if (allocations.length > 0) {
    await tx
      .insert(supplierPaymentAllocations)
      .values(allocations.map((a) => ({ ...a, paymentId: payment.id, storeId: input.storeId })));
  }
  await assertAdvanceCovered(tx, input.storeId, found.supplierId);
  return payment;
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
