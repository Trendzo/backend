/** An expense is a posted bill with expense lines, usually paid on the spot; undone by a void. */
import { and, eq, isNull, sql } from 'drizzle-orm';
import { purchaseBillLines, purchaseBills, purchaseReturns, supplierPaymentAllocations, supplierPayments } from '@/db/schema/index.js';
import type { Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import type { ExpenseCategory } from './bill-math.js';
import { prepareDraft, writeLines } from './draft.js';
import { recordPayment, voidPayment, type PaymentInput } from './payments.js';
import { lockBill, postBill } from './post-bill.js';

export type ExpenseInput = {
  category: ExpenseCategory;
  description: string;
  /** Before tax. Without a supplier there is no tax, so this is the amount paid. */
  amountPaise: number;
  rateBp?: number | undefined;
  expenseDate: string;
  supplierId?: string | null | undefined;
  supplierBillNo?: string | null | undefined;
  attachmentId?: string | null | undefined;
  clientKey: string;
  /** Absent: the supplier is owed. */
  paid?: Pick<PaymentInput, 'method' | 'fromDrawer' | 'reference'> | undefined;
};

export async function recordExpense(tx: Tx, input: ExpenseInput & { storeId: string; actorId: string }) {
  if (!input.paid && !input.supplierId) throw AppError.validation('Say how it was paid, or which supplier is owed');
  const { header, lines } = await prepareDraft(tx, input.storeId, {
    supplierId: input.supplierId,
    supplierBillNo: input.supplierBillNo,
    billDate: input.expenseDate,
    reverseCharge: false,
    attachmentId: input.attachmentId,
    lines: [
      {
        expenseCategory: input.category,
        description: input.description,
        qty: 1,
        unitCostPaise: input.amountPaise,
        rateBp: input.rateBp ?? 0,
      },
    ],
  });
  const id = newId(IdPrefix.PurchaseBill);
  await tx.insert(purchaseBills).values({ ...header, id, storeId: input.storeId, clientKey: input.clientKey, createdBy: input.actorId });
  await writeLines(tx, input.storeId, id, lines);
  const bill = await postBill(tx, { storeId: input.storeId, billId: id, actorId: input.actorId, unsupplied: true });
  if (input.paid && bill.payablePaise > 0) {
    await recordPayment(tx, {
      ...input.paid,
      storeId: input.storeId,
      actorId: input.actorId,
      supplierId: input.supplierId,
      direction: 'out',
      amountPaise: bill.payablePaise,
      paidDate: input.expenseDate,
      expenseBillId: bill.id,
      allocations: [{ billId: bill.id, amountPaise: bill.payablePaise }],
    });
  }
  return bill;
}

/** Take back an expense entered by mistake. Goods are corrected by a purchase return instead. */
export async function voidExpense(tx: Tx, input: { storeId: string; actorId: string; billId: string; reason: string }) {
  // Payments first (they may move drawer cash, and the day is locked before any bill).
  const made = await tx
    .select({ id: supplierPayments.id })
    .from(supplierPayments)
    .where(
      and(
        eq(supplierPayments.storeId, input.storeId),
        eq(supplierPayments.expenseBillId, input.billId),
        isNull(supplierPayments.voidedAt),
      ),
    );
  for (const p of made) await voidPayment(tx, { ...input, paymentId: p.id, withExpense: true });

  const bill = await lockBill(tx, input.storeId, input.billId);
  if (bill.status !== 'posted') throw new AppError(409, ErrorCode.InvalidState, `Only a posted bill can be voided; this one is ${bill.status}`);
  const lines = await tx.select().from(purchaseBillLines).where(eq(purchaseBillLines.billId, bill.id));
  if (lines.some((l) => l.variantId)) {
    throw new AppError(409, ErrorCode.InvalidState, 'This bill has goods: return them to the supplier instead');
  }
  const [returned] = await tx.select({ id: purchaseReturns.id }).from(purchaseReturns).where(eq(purchaseReturns.billId, bill.id)).limit(1);
  if (returned) throw new AppError(409, ErrorCode.InvalidState, 'This bill already has a return against it');
  // Anything else paid towards it stays with the supplier as an advance.
  await tx.delete(supplierPaymentAllocations).where(eq(supplierPaymentAllocations.billId, bill.id));
  const [voided] = await tx
    .update(purchaseBills)
    .set({ status: 'voided', updatedAt: sql`now()` })
    .where(eq(purchaseBills.id, bill.id))
    .returning();
  return voided!;
}
