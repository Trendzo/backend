/**
 * Posting turns a draft into the record: the figures are recomputed from the supplier and store as they are
 * now, the goods come into stock and the average cost moves. It happens once; the database freezes the bill.
 */
import { and, asc, eq, sql } from 'drizzle-orm';
import { purchaseBillLines, purchaseBills } from '@/db/schema/index.js';
import type { Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { istDate } from '@/shared/time/ist.js';
import { billContext } from './bill-context.js';
import { computeBillLine, computeBillTotals, lineCostPaise, type ExpenseCategory } from './bill-math.js';
import { moveGoods } from './stock-movement.js';

export async function lockBill(tx: Tx, storeId: string, billId: string) {
  const [bill] = await tx
    .select()
    .from(purchaseBills)
    .where(and(eq(purchaseBills.id, billId), eq(purchaseBills.storeId, storeId)))
    .for('update');
  if (!bill) throw new AppError(404, ErrorCode.NotFound, 'Purchase bill not found');
  return bill;
}

export async function postBill(
  tx: Tx,
  /** `unsupplied`: a petty expense, paid on the spot, may have no supplier. Goods and credit never do. */
  input: { storeId: string; billId: string; actorId: string; unsupplied?: boolean },
) {
  const bill = await lockBill(tx, input.storeId, input.billId);
  if (bill.status !== 'draft') {
    throw new AppError(409, ErrorCode.InvalidState, `This bill is already ${bill.status}`);
  }
  if (!bill.billDate) throw AppError.validation('Enter the bill date before posting');
  if (bill.billDate > istDate(new Date())) throw AppError.validation('The bill date is in the future');
  if (!bill.supplierId && !input.unsupplied) throw AppError.validation('Choose the supplier before posting');
  if (bill.supplierId && !bill.billNoNorm) throw AppError.validation("Enter the supplier's bill number before posting");

  const lines = await tx
    .select()
    .from(purchaseBillLines)
    .where(eq(purchaseBillLines.billId, bill.id))
    .orderBy(asc(purchaseBillLines.position));
  if (lines.length === 0) throw AppError.validation('Add at least one line before posting');

  const { ctx, supplier } = await billContext(tx, input.storeId, bill);
  // Where the supplier can charge tax, a missing rate is an omission, not nil-rated: nil is entered as 0.
  const taxed = ctx.supplierRegistered || ctx.reverseCharge;
  const unrated = lines.find((l) => l.rateBp === null);
  if (taxed && unrated) throw AppError.validation(`Choose the GST rate for: ${unrated.description}`);
  const computed = lines.map((l) =>
    computeBillLine({ ...l, rateBp: l.rateBp ?? 0, expenseCategory: l.expenseCategory as ExpenseCategory | null }, ctx),
  );
  for (const [i, line] of computed.entries()) {
    await tx.update(purchaseBillLines).set(line).where(eq(purchaseBillLines.id, lines[i]!.id));
  }
  // The printed total the draft was saved against stays the truth; only the split may have changed.
  const totals = computeBillTotals(computed, bill.reverseCharge, bill.totalPaise);

  const [posted] = await tx
    .update(purchaseBills)
    .set({ ...totals, supplierName: supplier?.name ?? null, supplierGstin: supplier?.gstin ?? null, taxSplit: ctx.split, status: 'posted', postedBy: input.actorId, postedAt: sql`now()`, updatedAt: sql`now()` })
    .where(eq(purchaseBills.id, bill.id))
    .returning();

  await moveGoods(
    tx,
    'receive',
    computed.flatMap((l) => (l.variantId ? [{ variantId: l.variantId, qty: l.qty, valuePaise: lineCostPaise(l) }] : [])),
    { actorId: input.actorId, refKind: 'purchase_bill', refId: bill.id },
  );
  return posted!;
}
