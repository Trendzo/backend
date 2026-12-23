import { and, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { purchaseBills, supplierPaymentAllocations, supplierPayments } from '@/db/schema/index.js';
import { recordAudit } from '@/shared/audit.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { violatesConstraint } from '@/shared/db/errors.js';
import type { Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { recordExpense, voidExpense } from '@/shared/purchases/expenses.js';
import { activeSupplier } from '@/shared/purchases/bill-context.js';
import { recordPayment, setAllocations, voidPayment } from '@/shared/purchases/payments.js';
import { accountCan, storeIdOf } from '@/shared/retailer/store-scope.js';
import type { AllocationsBody, ExpenseBody, ListPaymentsQuery, PaymentBody, VoidBody } from './payments.validators.js';

type Auth = AccessTokenPayload;

const audit = (tx: Tx, actor: Auth, action: string, resourceKind: string, id: string, after: Record<string, unknown>, note?: string) =>
  recordAudit({ actor, action, resourceKind, resourceId: id, after, note: note ?? null }, { tx });

export async function listPayments(input: { auth: Auth; query: z.infer<typeof ListPaymentsQuery> }) {
  const storeId = await storeIdOf(input.auth.sub);
  const { supplierId, from, to, limit } = input.query;
  const rows = await db.query.supplierPayments.findMany({
    where: and(
      eq(supplierPayments.storeId, storeId),
      supplierId ? eq(supplierPayments.supplierId, supplierId) : undefined,
      from ? gte(supplierPayments.paidDate, from) : undefined,
      to ? lte(supplierPayments.paidDate, to) : undefined,
    ),
    orderBy: [desc(supplierPayments.paidDate), desc(supplierPayments.createdAt)],
    limit,
  });
  const used = new Map(
    rows.length === 0
      ? []
      : (
          await db
            .select({ id: supplierPaymentAllocations.paymentId, paise: sql<number>`sum(${supplierPaymentAllocations.amountPaise})::bigint` })
            .from(supplierPaymentAllocations)
            .where(inArray(supplierPaymentAllocations.paymentId, rows.map((p) => p.id)))
            .groupBy(supplierPaymentAllocations.paymentId)
        ).map((r) => [r.id, Number(r.paise)]),
  );
  return ok(
    rows.map((p) => ({
      ...p,
      /** Money paid to a supplier that no bill has absorbed. */
      unallocatedPaise:
        p.direction === 'out' && p.supplierId && !p.expenseBillId && !p.voidedAt
          ? p.amountPaise - (used.get(p.id) ?? 0)
          : 0,
    })),
  );
}

export async function createPayment(input: { auth: Auth; body: z.infer<typeof PaymentBody> }) {
  const storeId = await storeIdOf(input.auth.sub);
  const run = () =>
    db.transaction(async (tx) => {
      // Paying off an archived supplier stays possible: only new purchases are stopped.
      await activeSupplier(tx, storeId, input.body.supplierId, { allowArchived: true });
      const { payment, replayed } = await recordPayment(tx, { ...input.body, storeId, actorId: input.auth.sub });
      if (!replayed) await audit(tx, input.auth, 'supplier_payment.create', 'supplier_payment', payment.id, payment);
      return ok(payment);
    });
  // The same request twice at once: the loser of the unique key reads the winner's payment.
  return run().catch((err) => {
    if (violatesConstraint(err, 'supplier_payments_client_key_uq')) return run();
    throw err;
  });
}

export async function cancelPayment(input: { auth: Auth; id: string; body: z.infer<typeof VoidBody> }) {
  const storeId = await storeIdOf(input.auth.sub);
  return db.transaction(async (tx) => {
    const payment = await voidPayment(tx, { storeId, actorId: input.auth.sub, paymentId: input.id, reason: input.body.reason });
    await audit(tx, input.auth, 'supplier_payment.void', 'supplier_payment', payment.id, payment, input.body.reason);
    return ok(payment);
  });
}

export async function allocatePayment(input: { auth: Auth; id: string; body: z.infer<typeof AllocationsBody> }) {
  const storeId = await storeIdOf(input.auth.sub);
  return db.transaction(async (tx) => {
    const payment = await setAllocations(tx, { storeId, paymentId: input.id, allocations: input.body.allocations });
    await audit(tx, input.auth, 'supplier_payment.allocate', 'supplier_payment', payment.id, input.body);
    return ok(payment);
  });
}

export async function createExpense(input: { auth: Auth; body: z.infer<typeof ExpenseBody> }) {
  const storeId = await storeIdOf(input.auth.sub);
  const body = input.body;
  // Floor staff file petty cash only: cash out of the drawer, no supplier account involved.
  const keepsBooks = await accountCan(input.auth.sub, 'purchases.manage');
  if (!keepsBooks && (body.supplierId || !body.paid?.fromDrawer)) {
    throw AppError.forbidden('You can record expenses paid in cash from the drawer only');
  }
  const replay = () =>
    db.query.purchaseBills.findFirst({
      where: and(eq(purchaseBills.storeId, storeId), eq(purchaseBills.clientKey, body.clientKey)),
    });
  const earlier = await replay();
  if (earlier) return ok(earlier);
  try {
    return await db.transaction(async (tx) => {
      const bill = await recordExpense(tx, { ...body, storeId, actorId: input.auth.sub });
      await audit(tx, input.auth, 'expense.create', 'purchase_bill', bill.id, bill);
      return ok(bill);
    });
  } catch (err) {
    if (violatesConstraint(err, 'purchase_bills_client_key_uq')) return ok((await replay())!);
    if (violatesConstraint(err, 'purchase_bills_supplier_no_uq')) {
      throw AppError.conflict(ErrorCode.DuplicateBill, 'This supplier bill number is already entered for the year');
    }
    throw err;
  }
}

export async function cancelExpense(input: { auth: Auth; id: string; body: z.infer<typeof VoidBody> }) {
  const storeId = await storeIdOf(input.auth.sub);
  return db.transaction(async (tx) => {
    const bill = await voidExpense(tx, { storeId, actorId: input.auth.sub, billId: input.id, reason: input.body.reason });
    await audit(tx, input.auth, 'expense.void', 'purchase_bill', bill.id, bill, input.body.reason);
    return ok(bill);
  });
}
