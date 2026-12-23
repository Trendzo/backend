/** Profit: the cost a unit had when it was sold, on the same documents and dates as its sale. */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { posSaleItemCosts, posSaleItems, variants } from '@/db/schema/index.js';
import { istDate } from '@/shared/time/ist.js';
import { newId } from '@/shared/ids.js';
import { auth, createMoneyWorld, type MoneyWorld } from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
let world: MoneyWorld;
const today = istDate(new Date());
beforeAll(async () => {
  app = buildApp();
  await app.ready();
  world = await createMoneyWorld(app, { posBilling: true });
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

async function ok(method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) {
  const res = await app.inject({ method, url: `/api/v1/retailer${url}`, headers: auth(world.retailerToken), ...(payload && { payload }) });
  expect(res.statusCode, res.body).toBe(200);
  return JSON.parse(res.body).data;
}
/** A cash sale at the counter. */
async function posSale(qty: number): Promise<{ saleId: string }> {
  const lines = [{ variantId: world.variantId, qty }];
  const { payablePaise } = await ok('POST', '/pos/quote', { lines });
  return ok('POST', '/pos/sales', {
    idempotencyKey: newId('idem'),
    lines,
    tenders: [{ method: 'cash', amountPaise: payablePaise, tenderedPaise: payablePaise }],
  });
}
const report = () => ok('GET', `/finance/profit?from=${today}&to=${today}`);

describe('profit report', () => {
  it('keeps a sale of unknown cost out of the margin, and costs later sales at what the unit cost then', async () => {
    await posSale(1);
    const before = await report();
    expect(before.uncostedUnits).toBe(1);
    expect(before.cogsPaise).toBe(0);
    expect(before.grossMarginPaise).toBe(0);
    expect(before.uncostedSalesPaise).toBe(before.netSalesPaise);

    const variant = (await db.query.variants.findFirst({ where: eq(variants.storeId, world.storeId) }))!;
    await ok('PUT', `/finance/costs/${variant.id}`, { costPaise: 100_00 });
    const sale = await posSale(2);
    // A later price of the goods changes nothing already sold.
    await ok('PUT', `/finance/costs/${variant.id}`, { costPaise: 900_00 });

    const [item] = await db.select().from(posSaleItems).where(eq(posSaleItems.saleId, sale.saleId));
    const [snap] = await db.select().from(posSaleItemCosts).where(eq(posSaleItemCosts.posSaleItemId, item!.id));
    expect(snap!.unitCostPaise).toBe(100_00);

    const after = await report();
    expect(after.cogsPaise).toBe(200_00);
    expect(after.units).toBe(3);
    expect(after.grossMarginPaise).toBe(after.netSalesPaise - after.uncostedSalesPaise - 200_00);
    expect(after.operatingProfitPaise).toBe(after.grossMarginPaise - after.platformFeesPaise - after.expensesPaise);
    expect(after.stock.uncostedUnits).toBe(0);

    // A unit handed back takes its cost out at what it was sold at, not at today's.
    const lines = [{ originalSaleItemId: item!.id, qty: 1 }];
    const quote = await ok('POST', `/pos/sales/${sale.saleId}/returns/quote`, { lines });
    await ok('POST', `/pos/sales/${sale.saleId}/returns`, {
      idempotencyKey: newId('idem'),
      reason: 'does not fit',
      lines,
      refundTenders: [{ method: 'cash', amountPaise: quote.refundPaise }],
    });
    const returned = await report();
    expect(returned.cogsPaise).toBe(100_00);
    expect(returned.units).toBe(2);
  });
});
