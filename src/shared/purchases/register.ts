/** The buy side of one period, line by line: what the accountant's sheets and the Tally file are both built from. */
import { and, asc, between, eq, inArray } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { loadBookDocs } from '@/shared/gst-recon/books.js';
import { purchaseBillLines, purchaseBills, purchaseReturnLines, purchaseReturns } from '@/db/schema/index.js';

export async function purchaseRegister(storeId: string, from: string, to: string) {
  const bills = await db
    .select({ bill: purchaseBills, line: purchaseBillLines })
    .from(purchaseBillLines)
    .innerJoin(purchaseBills, eq(purchaseBills.id, purchaseBillLines.billId))
    .where(and(eq(purchaseBills.storeId, storeId), inArray(purchaseBills.status, ['posted', 'reversed']), between(purchaseBills.billDate, from, to)))
    .orderBy(asc(purchaseBills.billDate), asc(purchaseBills.id), asc(purchaseBillLines.position));
  const returns = await db
    .select({ ret: purchaseReturns, amounts: purchaseReturnLines, line: purchaseBillLines, bill: purchaseBills })
    .from(purchaseReturnLines)
    .innerJoin(purchaseReturns, eq(purchaseReturns.id, purchaseReturnLines.returnId))
    .innerJoin(purchaseBillLines, eq(purchaseBillLines.id, purchaseReturnLines.billLineId))
    .innerJoin(purchaseBills, eq(purchaseBills.id, purchaseReturns.billId))
    .where(and(eq(purchaseReturns.storeId, storeId), between(purchaseReturns.returnDate, from, to)))
    .orderBy(asc(purchaseReturns.returnDate), asc(purchaseReturns.id), asc(purchaseBillLines.position));
  // ClosetX's commission paper is bought too, but it is netted from payouts: here for the books, never a payable.
  const commission = (await loadBookDocs(storeId))
    .filter((d) => (d.kind === 'commission_invoice' || d.kind === 'commission_note') && d.docDate >= from && d.docDate <= to)
    .sort((a, b) => a.docDate.localeCompare(b.docDate) || a.docNo.localeCompare(b.docNo));
  return { bills, returns, commission };
}

export type PurchaseRegister = Awaited<ReturnType<typeof purchaseRegister>>;
