/**
 * TDS under section 194-O: off until a rule is dated, decided by the seller's PAN and financial-year
 * sales, and snapshotted on the payout line so a paid order never recomputes differently.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { payoutOrders, payouts, retailerStores, tdsRates } from '@/db/schema/index.js';
import { newId } from '@/shared/ids.js';
import { computeCycleAggregate } from '@/shared/settlement/payout-math.js';
import { loadSettlementOrders, readSettlementRules } from '@/shared/settlement/load.js';
import { computeOrderSettlement } from '@/shared/settlement/order-settlement.js';
import { runCycle } from '@/shared/settlement/run-cycle.js';
import { tdsDeductions } from '@/shared/settlement/tds-report.js';
import { parseReturnPeriod } from '@/shared/time/ist.js';
import { auth, createMoneyWorld, makeClosedOrder, retireOutboxBacklog, type MoneyWorld } from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  // The rule is global: leave it off for every other suite.
  await db.delete(tdsRates);
  await app.close();
  await pool.end();
});
beforeEach(async () => {
  await retireOutboxBacklog();
  await db.delete(tdsRates);
});

async function rule(over: Partial<typeof tdsRates.$inferInsert> = {}) {
  await db.insert(tdsRates).values({
    id: newId('tdsr'), rateBp: 10, noPanRateBp: 500, thresholdPaise: 50_000_000, base: 'gross',
    effectiveFrom: new Date(Date.now() - 60_000), ...over,
  });
}
const setPan = (world: MoneyWorld, pan: string | null) =>
  db.update(retailerStores).set({ pan }).where(eq(retailerStores.id, world.storeId));
const preview = (world: MoneyWorld) => computeCycleAggregate(db, { storeId: world.storeId, cutoff: new Date() });
const pay = (world: MoneyWorld) =>
  runCycle({ storeId: world.storeId, cutoff: new Date(), bankAccountId: world.bankAccountId, actor: { type: 'admin', id: world.adminId } });

describe('TDS 194-O', () => {
  it('is off while no rule is dated', async () => {
    const world = await createMoneyWorld(app);
    await makeClosedOrder(world);
    expect((await preview(world)).tdsPaise).toBe(0n);
  });

  it('takes the no-PAN rate, the company rate, and exempts an individual under the threshold', async () => {
    const world = await createMoneyWorld(app);
    await makeClosedOrder(world);
    const before = await preview(world);
    await rule();
    const sales = BigInt(before.orders[0]!.settlement.salesGrossPaise);

    await setPan(world, null);
    const noPan = await preview(world);
    expect(noPan.tdsPaise).toBe((sales * 500n) / 10_000n);
    expect(noPan.netPaise).toBe(before.netPaise - noPan.tdsPaise);

    await setPan(world, 'AAFCK1234M'); // fourth letter C: a company, no threshold
    expect((await preview(world)).tdsPaise).toBe((sales * 10n) / 10_000n);

    await setPan(world, 'ABCPK1234M'); // individual
    expect((await preview(world)).tdsPaise).toBe(0n);
  });

  it('starts with the order that takes an individual past the threshold, counting earlier payouts', async () => {
    const world = await createMoneyWorld(app);
    await setPan(world, 'ABCHK1234M');
    await makeClosedOrder(world);
    const one = (await preview(world)).orders[0]!.settlement.salesGrossPaise;
    await rule({ thresholdPaise: one + 1 });
    await pay(world); // under the threshold
    await makeClosedOrder(world);
    const second = await preview(world);
    expect(second.tdsPaise).toBeGreaterThan(0n);
  });

  it('counts and reports a 31 March cut-off in the old year, whenever it is run', async () => {
    const world = await createMoneyWorld(app);
    await setPan(world, 'AAFCK1234M');
    await rule({ rateBp: 100, base: 'taxable', effectiveFrom: new Date('2020-01-01T00:00:00Z') });
    await makeClosedOrder(world);
    const run = await pay(world);
    await db.update(payouts)
      .set({ cycleStart: new Date('2025-03-01T00:00:00Z'), cycleEnd: new Date('2025-03-31T18:00:00Z') })
      .where(eq(payouts.id, run.payoutId));
    const [old] = await tdsDeductions({ ...parseReturnPeriod('2024-Q4'), storeId: world.storeId });
    const [line] = await db.select().from(payoutOrders).where(eq(payoutOrders.payoutId, run.payoutId));
    expect(old?.tdsPaise).toBe(Number(line!.tdsPaise));
    expect(old?.salesPaise).toBe(Number(line!.tdsBasePaise));
    expect(await tdsDeductions({ ...parseReturnPeriod('2025-Q1'), storeId: world.storeId })).toEqual([]);

    const csv = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/tds-register.csv?period=2024-Q4&format=csv',
      headers: auth(world.adminToken),
    });
    expect(csv.statusCode, csv.body).toBe(200);
    expect(csv.body).toContain('AAFCK1234M,100,1,');
  });

  it('snapshots the rule on the payout line, so a later rule does not change a paid order', async () => {
    const world = await createMoneyWorld(app);
    await setPan(world, 'AAFCK1234M');
    await rule({ rateBp: 100 });
    const order = await makeClosedOrder(world);
    const run = await pay(world);
    const [line] = await db.select().from(payoutOrders).where(eq(payoutOrders.orderId, order.id));
    const [payout] = await db.select().from(payouts).where(eq(payouts.id, run.payoutId));
    expect(line!.tdsPaise).toBeGreaterThan(0n);
    expect(line!.tdsRateBpSnap).toBe(100);
    expect(line!.tdsBaseSnap).toBe('gross');
    expect(payout!.tdsPaise).toBe(line!.tdsPaise);

    await rule({ rateBp: 900, base: 'taxable', effectiveFrom: new Date(Date.now() - 1000) });
    const [loaded] = await loadSettlementOrders(db, [order.id]);
    const again = computeOrderSettlement(loaded!.order, await readSettlementRules(db));
    expect(BigInt(again.netPaise)).toBe(line!.netPaise);
    expect(BigInt(again.tdsPaise)).toBe(line!.tdsPaise);
  });
});
