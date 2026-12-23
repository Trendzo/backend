/**
 * TDS the marketplace deducts from a seller under section 194-O: which rule applies to each order of a
 * payout. The arithmetic is in `computeOrderSettlement`; the result is snapshotted on `payout_orders`.
 * Provisional until the CA confirms the base, the threshold and the crossing-order treatment.
 */
import { and, desc, eq, gte, lt, lte, sql } from 'drizzle-orm';
import { payoutOrders, payouts, retailerStores, tdsRates } from '@/db/schema/index.js';
import type { Executor } from '@/shared/db/executor.js';
import { istFiscalYearRange } from '@/shared/time/ist.js';
import type { TdsSnapshot } from './order-settlement.js';

export type TdsRule = typeof tdsRates.$inferSelect;

/** The rule in force at `at`, or null while TDS is switched off. */
export async function readTdsRule(exec: Executor, at: Date = new Date()): Promise<TdsRule | null> {
  const [row] = await exec
    .select()
    .from(tdsRates)
    .where(lte(tdsRates.effectiveFrom, at))
    .orderBy(desc(tdsRates.effectiveFrom))
    .limit(1);
  return row ?? null;
}

/** The fourth letter of a PAN says what holds it: P is an individual, H a Hindu undivided family. */
const isIndividualOrHuf = (pan: string) => /^[A-Z]{3}[PH]/i.test(pan);

/**
 * A function to call once per unclaimed order, oldest first, with the order's kept sales value. It keeps the
 * running financial-year total that the individual/HUF exemption is measured against.
 */
export async function loadTdsDecider(
  exec: Executor,
  input: { storeId: string; at: Date },
): Promise<(salesGrossPaise: number) => TdsSnapshot | undefined> {
  const rule = await readTdsRule(exec, input.at);
  if (!rule) return () => undefined;
  const [store] = await exec
    .select({ pan: retailerStores.pan })
    .from(retailerStores)
    .where(eq(retailerStores.id, input.storeId))
    .limit(1);
  const pan = store?.pan?.trim() ?? '';
  if (!pan) return () => ({ rateBp: rule.noPanRateBp, base: rule.base });
  const taxed = { rateBp: rule.rateBp, base: rule.base };
  if (!isIndividualOrHuf(pan)) return () => taxed;

  const year = istFiscalYearRange(input.at);
  const [paid] = await exec
    .select({
      total: sql<string>`coalesce(sum(greatest(0, ${payoutOrders.grossPaise} - ${payoutOrders.feesWithheldPaise}
        - ${payoutOrders.returnedItemsPaise} + ${payoutOrders.reimbursementPaise})), 0)`,
    })
    .from(payoutOrders)
    // The year a payout belongs to is its cut-off's, the date the rule above was also chosen by.
    .innerJoin(payouts, eq(payouts.id, payoutOrders.payoutId))
    .where(and(eq(payoutOrders.storeId, input.storeId), gte(payouts.cycleEnd, year.start), lt(payouts.cycleEnd, year.end)));
  let total = Number(paid?.total ?? 0);
  return (salesGrossPaise) => {
    total += salesGrossPaise;
    return total > rule.thresholdPaise ? taxed : undefined;
  };
}
