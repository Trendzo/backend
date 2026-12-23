import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db/client.js';
import { productListings, variantCosts, variants } from '@/db/schema/index.js';
import { recordAudit } from '@/shared/audit.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { setCost } from '@/shared/inventory/cost.js';
import { activeSupplier } from '@/shared/purchases/bill-context.js';
import { expenseTotals, payables, supplierLedger } from '@/shared/purchases/ledger.js';
import { profitReport } from '@/shared/reports/profit.js';
import { storeIdOf } from '@/shared/retailer/store-scope.js';
import { isCalendarDate, istDate } from '@/shared/time/ist.js';

type Auth = AccessTokenPayload;
const date = z.string().refine(isCalendarDate, 'Use a real date, YYYY-MM-DD');
export const ExpenseSummaryQuery = z.object({ from: date, to: date });
export const ProfitQuery = ExpenseSummaryQuery.refine((q) => q.from <= q.to, 'The period ends before it starts').refine(
  (q) => Date.parse(q.to) - Date.parse(q.from) <= 366 * 86_400_000,
  'Pick a period of a year or less',
);
export const CostBody = z.object({ costPaise: z.number().int().min(0).max(1_000_000_000) }).strict();
export const CostsQuery = z.object({ missing: z.enum(['true', 'false']).transform((v) => v === 'true').optional() });

export async function ledger(input: { auth: Auth; id: string }) {
  const storeId = await storeIdOf(input.auth.sub);
  const supplier = await activeSupplier(db, storeId, input.id, { allowArchived: true });
  return ok({ supplier, entries: await supplierLedger(db, storeId, supplier.id) });
}

export async function outstanding(input: { auth: Auth }) {
  return ok(await payables(db, await storeIdOf(input.auth.sub), istDate(new Date())));
}

export async function expenses(input: { auth: Auth; query: z.infer<typeof ExpenseSummaryQuery> }) {
  return ok(await expenseTotals(db, await storeIdOf(input.auth.sub), input.query.from, input.query.to));
}

export async function profit(input: { auth: Auth; query: z.infer<typeof ProfitQuery> }) {
  return ok(await profitReport(await storeIdOf(input.auth.sub), input.query.from, input.query.to));
}

/** Products in stock with what a unit cost, or only those whose cost is not known yet. */
export async function costs(input: { auth: Auth; query: z.infer<typeof CostsQuery> }) {
  const storeId = await storeIdOf(input.auth.sub);
  const rows = await db
    .select({
      variantId: variants.id,
      name: productListings.name,
      attributesLabel: variants.attributesLabel,
      stock: variants.stock,
      costPaise: variantCosts.costPaise,
    })
    .from(variants)
    .innerJoin(productListings, eq(productListings.id, variants.listingId))
    .leftJoin(variantCosts, eq(variantCosts.variantId, variants.id))
    .where(and(eq(variants.storeId, storeId), gt(variants.stock, 0), input.query.missing ? isNull(variantCosts.costPaise) : undefined))
    .orderBy(asc(productListings.name), asc(variants.attributesLabel))
    .limit(500);
  return ok(rows);
}

/** A cost typed by hand: for stock that predates purchase bills. Affects sales from now on, never past ones. */
export async function changeCost(input: { auth: Auth; variantId: string; body: z.infer<typeof CostBody> }) {
  const storeId = await storeIdOf(input.auth.sub);
  return db.transaction(async (tx) => {
    const [variant] = await tx
      .select({ id: variants.id })
      .from(variants)
      .where(and(eq(variants.storeId, storeId), eq(variants.id, input.variantId)))
      .for('update');
    if (!variant) throw new AppError(404, ErrorCode.NotFound, 'Product not found');
    const [before] = await tx.select().from(variantCosts).where(eq(variantCosts.variantId, variant.id));
    await setCost(tx, variant.id, input.body.costPaise);
    await recordAudit(
      {
        actor: input.auth,
        action: 'cost.edit',
        resourceKind: 'variant',
        resourceId: variant.id,
        before: { costPaise: before?.costPaise ?? null },
        after: input.body,
      },
      { tx },
    );
    return ok({ variantId: variant.id, costPaise: input.body.costPaise });
  });
}
