import { and, asc, desc, inArray, eq, gte, lte, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { purchaseBillLines, purchaseBills, purchaseReturnLines, purchaseReturns, suppliers } from '@/db/schema/index.js';
import { recordAudit } from '@/shared/audit.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { violatesConstraint } from '@/shared/db/errors.js';
import type { Executor, Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { prepareDraft, writeLines } from '@/shared/purchases/draft.js';
import { lockBill, postBill } from '@/shared/purchases/post-bill.js';
import { outstandingOf } from '@/shared/purchases/payments.js';
import { returnGoods } from '@/shared/purchases/return-goods.js';
import { storeIdOf } from '@/shared/retailer/store-scope.js';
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
  const returnedQty = new Map(
    (
      await exec
        .select({ lineId: purchaseReturnLines.billLineId, qty: sql<number>`sum(${purchaseReturnLines.qty})::int` })
        .from(purchaseReturnLines)
        .innerJoin(purchaseReturns, eq(purchaseReturns.id, purchaseReturnLines.returnId))
        .where(eq(purchaseReturns.billId, billId))
        .groupBy(purchaseReturnLines.billLineId)
    ).map((r) => [r.lineId, r.qty]),
  );
  return {
    ...bill,
    outstandingPaise: await outstandingFor(exec, bill),
    lines: lines.map((l) => ({ ...l, returnedQty: returnedQty.get(l.id) ?? 0 })),
    returns,
  };
}

/** Only a posted bill owes anything: drafts are not yet debts, and the rest were undone. */
const owes = (bill: { status: string }) => bill.status === 'posted' || bill.status === 'reversed';
const outstandingFor = async (exec: Executor, bill: { id: string; status: string }) =>
  owes(bill) ? (await outstandingOf(exec, [bill.id])).get(bill.id)! : 0;

const duplicate = (err: unknown) => {
  if (violatesConstraint(err, 'purchase_bills_supplier_no_uq')) {
    throw AppError.conflict(ErrorCode.DuplicateBill, 'This supplier bill number is already entered for the year');
  }
  throw err;
};

const audit = (tx: Tx, actor: Auth, action: string, id: string, after: Record<string, unknown>) =>
  recordAudit({ actor, action, resourceKind: 'purchase_bill', resourceId: id, after }, { tx });

export async function listBills(input: { auth: Auth; query: z.infer<typeof ListBillsQuery> }) {
  const storeId = await storeIdOf(input.auth.sub);
  const { status, supplierId, from, to, limit, type } = input.query;
  // Goods bills name a product on some line; expense bills on none.
  const hasGoods = sql`EXISTS (SELECT 1 FROM purchase_bill_lines l WHERE l.bill_id = ${purchaseBills.id} AND l.variant_id IS NOT NULL)`;
  const rows = await db.query.purchaseBills.findMany({
    where: and(
      eq(purchaseBills.storeId, storeId),
      status ? eq(purchaseBills.status, status) : undefined,
      supplierId ? eq(purchaseBills.supplierId, supplierId) : undefined,
      from ? gte(purchaseBills.billDate, from) : undefined,
      to ? lte(purchaseBills.billDate, to) : undefined,
      type === 'goods' ? hasGoods : type === 'expense' ? sql`NOT ${hasGoods}` : undefined,
    ),
    // Drafts without a date yet come first, then newest bill first.
    orderBy: [sql`${purchaseBills.billDate} DESC NULLS FIRST`, desc(purchaseBills.createdAt)],
    limit,
  });
  const owed = await outstandingOf(db, rows.filter(owes).map((r) => r.id));
  // A draft carries no name snapshot yet (that is taken on posting), so it is listed under the supplier's own.
  const unnamed = rows.flatMap((r) => (!r.supplierName && r.supplierId ? [r.supplierId] : []));
  const names = new Map(
    unnamed.length
      ? (await db.select({ id: suppliers.id, name: suppliers.name }).from(suppliers).where(inArray(suppliers.id, unnamed))).map((x) => [x.id, x.name])
      : [],
  );
  return ok(
    rows.map((r) => ({ ...r, supplierName: r.supplierName ?? names.get(r.supplierId ?? '') ?? null, outstandingPaise: owed.get(r.id) ?? 0 })),
  );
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
      const { header, lines } = await prepareDraft(tx, storeId, draft);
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
      const { header, lines } = await prepareDraft(tx, storeId, input.body);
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
    const { created, replayed } = await returnGoods(tx, { ...input.body, storeId, billId: input.id, actorId: input.auth.sub });
    if (!replayed) await audit(tx, input.auth, 'purchase_bill.return', input.id, created);
    return ok(await view(tx, storeId, input.id));
  });
}
