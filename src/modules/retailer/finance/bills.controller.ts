import { and, asc, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { financeAttachments, purchaseBillLines, purchaseBills, purchaseReturns, variants } from '@/db/schema/index.js';
import { recordAudit } from '@/shared/audit.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { violatesConstraint } from '@/shared/db/errors.js';
import type { Executor, Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { billContext } from '@/shared/purchases/bill-context.js';
import { computeBillLine, computeBillTotals, normalizeBillNo } from '@/shared/purchases/bill-math.js';
import { lockBill, postBill } from '@/shared/purchases/post-bill.js';
import { returnGoods } from '@/shared/purchases/return-goods.js';
import { storeIdOf } from '@/shared/retailer/store-scope.js';
import { istDayRange, istFiscalYear } from '@/shared/time/ist.js';
import type { CreateBillBody, ListBillsQuery, ReturnBody, SaveBillBody } from './bills.validators.js';

type Auth = AccessTokenPayload;
type Draft = z.infer<typeof SaveBillBody>;

async function view(exec: Executor, storeId: string, billId: string) {
  const [bill] = await exec
    .select()
    .from(purchaseBills)
    .where(and(eq(purchaseBills.id, billId), eq(purchaseBills.storeId, storeId)));
  if (!bill) throw new AppError(404, ErrorCode.NotFound, 'Purchase bill not found');
  const lines = await exec
    .select()
    .from(purchaseBillLines)
    .where(eq(purchaseBillLines.billId, billId))
    .orderBy(asc(purchaseBillLines.position));
  const returns = await exec.select().from(purchaseReturns).where(eq(purchaseReturns.billId, billId));
  return { ...bill, lines, returns };
}

const duplicate = (err: unknown) => {
  if (violatesConstraint(err, 'purchase_bills_supplier_no_uq')) {
    throw AppError.conflict(ErrorCode.DuplicateBill, 'This supplier bill number is already entered for the year');
  }
  throw err;
};

/** Every variant and attachment named must be this store's own: a clear 404 rather than a foreign-key error. */
async function assertOwnReferences(exec: Executor, storeId: string, draft: Draft) {
  const ids = [...new Set(draft.lines.flatMap((l) => (l.variantId ? [l.variantId] : [])))];
  if (ids.length > 0) {
    const found = await exec
      .select({ id: variants.id, pricePaise: variants.pricePaise })
      .from(variants)
      .where(and(eq(variants.storeId, storeId), inArray(variants.id, ids)));
    if (found.length !== ids.length) throw new AppError(404, ErrorCode.NotFound, 'Product not found');
    // An unpriced variant is a draft's placeholder, replaced when real sizes are added: a bill must not pin it.
    if (found.some((v) => v.pricePaise === 0)) throw AppError.validation('Set a selling price on the product first');
  }
  if (draft.attachmentId) {
    const [file] = await exec
      .select({ id: financeAttachments.id })
      .from(financeAttachments)
      .where(and(eq(financeAttachments.storeId, storeId), eq(financeAttachments.id, draft.attachmentId)));
    if (!file) throw new AppError(404, ErrorCode.NotFound, 'Attachment not found');
  }
}

/** The header and lines a draft is stored as. */
async function prepare(tx: Tx, storeId: string, draft: Draft) {
  await assertOwnReferences(tx, storeId, draft);
  const { supplier, ctx } = await billContext(tx, storeId, draft);
  const lines = draft.lines.map((l) => computeBillLine(l, ctx));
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

async function writeLines(tx: Tx, storeId: string, billId: string, lines: Awaited<ReturnType<typeof prepare>>['lines']) {
  await tx.delete(purchaseBillLines).where(eq(purchaseBillLines.billId, billId));
  if (lines.length === 0) return;
  await tx.insert(purchaseBillLines).values(
    lines.map((l, position) => ({ ...l, id: newId(IdPrefix.PurchaseBillLine), storeId, billId, position })),
  );
}

const audit = (tx: Tx, actor: Auth, action: string, id: string, after: Record<string, unknown>) =>
  recordAudit({ actor, action, resourceKind: 'purchase_bill', resourceId: id, after }, { tx });

export async function listBills(input: { auth: Auth; query: z.infer<typeof ListBillsQuery> }) {
  const storeId = await storeIdOf(input.auth.sub);
  const { status, supplierId, from, to, limit } = input.query;
  const rows = await db.query.purchaseBills.findMany({
    where: and(
      eq(purchaseBills.storeId, storeId),
      status ? eq(purchaseBills.status, status) : undefined,
      supplierId ? eq(purchaseBills.supplierId, supplierId) : undefined,
      from ? gte(purchaseBills.billDate, from) : undefined,
      to ? lte(purchaseBills.billDate, to) : undefined,
    ),
    // Drafts without a date yet come first, then newest bill first.
    orderBy: [sql`${purchaseBills.billDate} DESC NULLS FIRST`, desc(purchaseBills.createdAt)],
    limit,
  });
  return ok(rows);
}

export async function getBill(input: { auth: Auth; id: string }) {
  return ok(await view(db, await storeIdOf(input.auth.sub), input.id));
}

export async function createBill(input: { auth: Auth; body: z.infer<typeof CreateBillBody> }) {
  const storeId = await storeIdOf(input.auth.sub);
  const { clientKey, ...draft } = input.body;
  const replay = async () => {
    const row = await db.query.purchaseBills.findFirst({
      where: and(eq(purchaseBills.storeId, storeId), eq(purchaseBills.clientKey, clientKey)),
    });
    return row ? ok(await view(db, storeId, row.id)) : null;
  };
  const earlier = await replay();
  if (earlier) return earlier;
  try {
    return await db.transaction(async (tx) => {
      const { header, lines } = await prepare(tx, storeId, draft);
      const id = newId(IdPrefix.PurchaseBill);
      await tx.insert(purchaseBills).values({ ...header, id, storeId, clientKey, createdBy: input.auth.sub });
      await writeLines(tx, storeId, id, lines);
      await audit(tx, input.auth, 'purchase_bill.create', id, header);
      return ok(await view(tx, storeId, id));
    });
  } catch (err) {
    // The same request twice at once: the second finds the first's bill.
    if (violatesConstraint(err, 'purchase_bills_client_key_uq')) return (await replay())!;
    return duplicate(err);
  }
}

export async function replaceBill(input: { auth: Auth; id: string; body: Draft }) {
  const storeId = await storeIdOf(input.auth.sub);
  return db
    .transaction(async (tx) => {
      const bill = await lockBill(tx, storeId, input.id);
      if (bill.status !== 'draft') {
        throw new AppError(409, ErrorCode.InvalidState, `A ${bill.status} bill cannot be edited`);
      }
      const { header, lines } = await prepare(tx, storeId, input.body);
      await tx.update(purchaseBills).set({ ...header, updatedAt: sql`now()` }).where(eq(purchaseBills.id, bill.id));
      await writeLines(tx, storeId, bill.id, lines);
      await audit(tx, input.auth, 'purchase_bill.update', bill.id, header);
      return ok(await view(tx, storeId, bill.id));
    })
    .catch(duplicate);
}

export async function cancelBill(input: { auth: Auth; id: string }) {
  const storeId = await storeIdOf(input.auth.sub);
  return db.transaction(async (tx) => {
    const bill = await lockBill(tx, storeId, input.id);
    if (bill.status !== 'draft') {
      throw new AppError(409, ErrorCode.InvalidState, `Only a draft can be cancelled; return the goods of a ${bill.status} bill`);
    }
    // Its lines go with it, so a cancelled draft does not keep a product from being deleted.
    await tx.delete(purchaseBillLines).where(eq(purchaseBillLines.billId, bill.id));
    await tx.update(purchaseBills).set({ status: 'cancelled', updatedAt: sql`now()` }).where(eq(purchaseBills.id, bill.id));
    await audit(tx, input.auth, 'purchase_bill.cancel', bill.id, { status: 'cancelled' });
    return ok(await view(tx, storeId, bill.id));
  });
}

export async function post(input: { auth: Auth; id: string }) {
  const storeId = await storeIdOf(input.auth.sub);
  return db.transaction(async (tx) => {
    const posted = await postBill(tx, { storeId, billId: input.id, actorId: input.auth.sub });
    await audit(tx, input.auth, 'purchase_bill.post', posted.id, posted);
    return ok(await view(tx, storeId, posted.id));
  });
}

export async function createReturn(input: { auth: Auth; id: string; body: z.infer<typeof ReturnBody> }) {
  const storeId = await storeIdOf(input.auth.sub);
  return db.transaction(async (tx) => {
    const created = await returnGoods(tx, { ...input.body, storeId, billId: input.id, actorId: input.auth.sub });
    await audit(tx, input.auth, 'purchase_bill.return', input.id, created);
    return ok(await view(tx, storeId, input.id));
  });
}
