/**
 * A purchase return: goods (or a charge) sent back against a posted bill, priced off that bill so any number of
 * partial returns add up to it exactly. A bill returned in full is `reversed`, and may be entered again.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { purchaseBillLines, purchaseBills, purchaseReturnLines, purchaseReturns } from '@/db/schema/index.js';
import type { Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { DocumentSeries, nextDocumentNumber } from '@/shared/invoicing/numbering.js';
import { proRataShare } from '@/shared/money/allocate.js';
import { istDate, istDayRange } from '@/shared/time/ist.js';
import { loadStore } from './bill-context.js';
import { grossOf, lineCostPaise, sumAmounts, TAX_AMOUNT_KEYS, type TaxAmounts } from './bill-math.js';
import { lockBill } from './post-bill.js';
import { releaseExcess } from './payments.js';
import { moveGoods } from './stock-movement.js';

export type ReturnInput = {
  returnDate: string;
  supplierNoteNo?: string | undefined;
  supplierNoteDate?: string | undefined;
  reason?: string | undefined;
  clientKey: string;
  lines: Array<{ billLineId: string; qty: number }>;
};

export async function returnGoods(tx: Tx, input: ReturnInput & { storeId: string; billId: string; actorId: string }) {
  const bill = await lockBill(tx, input.storeId, input.billId);
  const [replay] = await tx
    .select()
    .from(purchaseReturns)
    .where(and(eq(purchaseReturns.storeId, input.storeId), eq(purchaseReturns.clientKey, input.clientKey)));
  if (replay) {
    if (replay.billId !== bill.id) {
      throw new AppError(409, ErrorCode.IdempotencyConflict, 'This request key was used for another bill');
    }
    return { created: replay, replayed: true };
  }
  if (bill.status !== 'posted') {
    throw new AppError(409, ErrorCode.InvalidState, `Only a posted bill can be returned against; this one is ${bill.status}`);
  }
  if (!bill.supplierId) throw new AppError(409, ErrorCode.InvalidState, 'This bill has no supplier to return to');
  if (input.returnDate < bill.billDate! || input.returnDate > istDate(new Date())) {
    throw AppError.validation('The return date must be between the bill date and today');
  }

  const lines = await tx.select().from(purchaseBillLines).where(eq(purchaseBillLines.billId, bill.id));
  const earlier = await tx
    .select()
    .from(purchaseReturnLines)
    .where(inArray(purchaseReturnLines.billLineId, lines.map((l) => l.id)));
  const done = new Map(
    lines.map((l) => {
      const rows = earlier.filter((e) => e.billLineId === l.id);
      return [l.id, { qty: rows.reduce((n, r) => n + r.qty, 0), amounts: sumAmounts(rows) }];
    }),
  );

  const returned = input.lines.map(({ billLineId, qty }) => {
    const line = lines.find((l) => l.id === billLineId);
    if (!line) throw new AppError(404, ErrorCode.NotFound, 'That line is not on this bill');
    const before = done.get(line.id)!;
    if (qty > line.qty - before.qty) {
      throw AppError.validation(`Only ${line.qty - before.qty} of "${line.description}" can still be returned`);
    }
    const amounts = {} as TaxAmounts;
    for (const k of TAX_AMOUNT_KEYS) amounts[k] = proRataShare(line[k], line.qty, qty, before.qty, before.amounts[k]);
    return { line, qty, amounts };
  });

  const inFull = lines.every(
    (l) => done.get(l.id)!.qty + (returned.find((r) => r.line.id === l.id)?.qty ?? 0) === l.qty,
  );
  const sums = sumAmounts(returned.map((r) => r.amounts));
  // The last return takes the bill's round-off with it, so the two cancel to the paisa.
  const roundOff = inFull ? bill.roundOffPaise : 0;
  const totalPaise = grossOf(sums) + roundOff;
  const payableReductionPaise = Math.max(0, (bill.reverseCharge ? sums.taxablePaise : grossOf(sums)) + roundOff);

  const store = await loadStore(tx, input.storeId);
  const { number } = await nextDocumentNumber(tx, {
    legalEntityId: store.legalEntityId,
    series: DocumentSeries.purchaseReturn,
    issuedAt: istDayRange(input.returnDate).start,
  });
  const [created] = await tx
    .insert(purchaseReturns)
    .values({
      id: newId(IdPrefix.PurchaseReturn),
      storeId: input.storeId,
      billId: bill.id,
      number,
      returnDate: input.returnDate,
      supplierNoteNo: input.supplierNoteNo ?? null,
      supplierNoteDate: input.supplierNoteDate ?? null,
      reason: input.reason ?? null,
      ...sums,
      totalPaise,
      payableReductionPaise,
      clientKey: input.clientKey,
      createdBy: input.actorId,
    })
    .returning();
  await tx.insert(purchaseReturnLines).values(
    returned.map((r) => ({
      id: newId(IdPrefix.PurchaseReturnLine),
      returnId: created!.id,
      billLineId: r.line.id,
      qty: r.qty,
      ...r.amounts,
    })),
  );
  if (inFull) {
    await tx.update(purchaseBills).set({ status: 'reversed', updatedAt: sql`now()` }).where(eq(purchaseBills.id, bill.id));
  }
  // What was already paid beyond the reduced bill becomes an advance with the supplier.
  await releaseExcess(tx, bill.id);
  await moveGoods(
    tx,
    'return',
    returned.flatMap((r) =>
      r.line.variantId
        ? [{ variantId: r.line.variantId, qty: r.qty, valuePaise: lineCostPaise({ ...r.amounts, itcStatus: r.line.itcStatus }) }]
        : [],
    ),
    { actorId: input.actorId, refKind: 'purchase_return', refId: created!.id },
  );
  return { created: created!, replayed: false };
}
