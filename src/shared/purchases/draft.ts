/** A draft bill as it is stored: checked references, computed lines and header. */
import { and, eq, inArray } from 'drizzle-orm';
import { financeAttachments, productListings, purchaseBillLines, variants } from '@/db/schema/index.js';
import type { Executor, Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { istDayRange, istFiscalYear } from '@/shared/time/ist.js';
import { billContext } from './bill-context.js';
import { computeBillLine, computeBillTotals, normalizeBillNo, type BillLineInput } from './bill-math.js';

export type BillDraft = {
  supplierId?: string | null | undefined;
  supplierBillNo?: string | null | undefined;
  billDate?: string | null | undefined;
  dueDate?: string | null | undefined;
  reverseCharge: boolean;
  statedTotalPaise?: number | undefined;
  attachmentId?: string | null | undefined;
  note?: string | null | undefined;
  lines: BillLineInput[];
};

/** Every variant and attachment named must be this store's own: a clear 404 rather than a foreign-key error. */
async function assertOwnReferences(exec: Executor, storeId: string, draft: BillDraft) {
  const hsnOf = new Map<string, string | null>();
  const ids = [...new Set(draft.lines.flatMap((l) => (l.variantId ? [l.variantId] : [])))];
  if (ids.length > 0) {
    const found = await exec
      .select({ id: variants.id, pricePaise: variants.pricePaise, hsn: productListings.hsn })
      .from(variants)
      .innerJoin(productListings, eq(productListings.id, variants.listingId))
      .where(and(eq(variants.storeId, storeId), inArray(variants.id, ids)));
    if (found.length !== ids.length) throw new AppError(404, ErrorCode.NotFound, 'Product not found');
    // An unpriced variant is a draft's placeholder, replaced when real sizes are added: a bill must not pin it.
    if (found.some((v) => v.pricePaise === 0)) throw AppError.validation('Set a selling price on the product first');
    for (const v of found) hsnOf.set(v.id, v.hsn);
  }
  if (draft.attachmentId) {
    const [file] = await exec
      .select({ id: financeAttachments.id })
      .from(financeAttachments)
      .where(and(eq(financeAttachments.storeId, storeId), eq(financeAttachments.id, draft.attachmentId)));
    if (!file) throw new AppError(404, ErrorCode.NotFound, 'Attachment not found');
  }
  return hsnOf;
}

/** The header and lines a draft is stored as. */
export async function prepareDraft(tx: Tx, storeId: string, draft: BillDraft) {
  const hsnOf = await assertOwnReferences(tx, storeId, draft);
  const { supplier, ctx } = await billContext(tx, storeId, draft);
  const lines = draft.lines.map((l) => computeBillLine({ ...l, hsn: l.hsn ?? hsnOf.get(l.variantId ?? '') }, ctx));
  const billDate = draft.billDate ?? null;
  const dueDate =
    draft.dueDate ??
    (billDate && supplier
      ? new Date(Date.parse(`${billDate}T00:00:00Z`) + supplier.creditDays * 86_400_000).toISOString().slice(0, 10)
      : null);
  if (dueDate && billDate && dueDate < billDate) throw AppError.validation('The due date is before the bill date');
  const billNoNorm = draft.supplierBillNo ? normalizeBillNo(draft.supplierBillNo) || null : null;
  const header = {
    supplierId: draft.supplierId ?? null,
    supplierBillNo: draft.supplierBillNo ?? null,
    billNoNorm,
    billDate,
    dueDate,
    fiscalYear: billDate ? istFiscalYear(istDayRange(billDate).start) : null,
    taxSplit: ctx.split,
    reverseCharge: draft.reverseCharge,
    attachmentId: draft.attachmentId ?? null,
    note: draft.note ?? null,
    ...computeBillTotals(lines, draft.reverseCharge, draft.statedTotalPaise),
  };
  return { header, lines };
}

export async function writeLines(tx: Tx, storeId: string, billId: string, lines: Awaited<ReturnType<typeof prepareDraft>>['lines']) {
  await tx.delete(purchaseBillLines).where(eq(purchaseBillLines.billId, billId));
  if (lines.length === 0) return;
  await tx.insert(purchaseBillLines).values(
    lines.map((l, position) => ({ ...l, id: newId(IdPrefix.PurchaseBillLine), storeId, billId, position })),
  );
}
