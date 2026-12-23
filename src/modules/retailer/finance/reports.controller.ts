import { z } from 'zod';
import { db } from '@/db/client.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { ok } from '@/shared/http/envelope.js';
import { activeSupplier } from '@/shared/purchases/bill-context.js';
import { expenseTotals, payables, supplierLedger } from '@/shared/purchases/ledger.js';
import { storeIdOf } from '@/shared/retailer/store-scope.js';
import { isCalendarDate, istDate } from '@/shared/time/ist.js';

type Auth = AccessTokenPayload;
const date = z.string().refine(isCalendarDate, 'Use a real date, YYYY-MM-DD');
export const ExpenseSummaryQuery = z.object({ from: date, to: date });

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
