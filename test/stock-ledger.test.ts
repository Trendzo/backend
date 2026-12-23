/**
 * The stock ledger is written by the database: every change to `variants.stock` leaves exactly one row,
 * carrying the reason the writer stated, and the rows sum to the stock.
 */
import { and, asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { inventoryAdjustments, productListings, variants } from '@/db/schema/index.js';
import { setStockContext } from '@/shared/inventory/stock-context.js';
import { auth, createMoneyWorld, makeClosedOrder, type MoneyWorld } from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
let world: MoneyWorld;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
  world = await createMoneyWorld(app);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

const ledger = (variantId: string) =>
  db.select().from(inventoryAdjustments)
    .where(and(eq(inventoryAdjustments.variantId, variantId), eq(inventoryAdjustments.byDb, true)))
    .orderBy(asc(inventoryAdjustments.at));

async function expectAddsUp() {
  const rows = await db.execute(sql`
    SELECT v.id FROM variants v
    LEFT JOIN (SELECT variant_id, sum(delta) s FROM inventory_adjustments WHERE by_db GROUP BY variant_id) t ON t.variant_id = v.id
    WHERE v.store_id = ${world.storeId} AND v.stock <> coalesce(t.s, 0)`);
  expect(rows.rows).toEqual([]);
}

const anyVariant = async () => (await db.select().from(variants).where(eq(variants.storeId, world.storeId)).limit(1))[0]!;

describe('stock ledger', () => {
  it('records a sale through delivery, which used to leave no row', async () => {
    const order = await makeClosedOrder(world);
    const sold = await db.select().from(inventoryAdjustments)
      .where(and(eq(inventoryAdjustments.refId, order.id), eq(inventoryAdjustments.reason, 'order_confirmation')));
    expect(sold.length).toBeGreaterThan(0);
    expect(sold[0]!.delta).toBeLessThan(0);
    await expectAddsUp();
  });

  it('records a change made with no stated reason, and nothing when stock does not move', async () => {
    const v = await anyVariant();
    const before = (await ledger(v.id)).length;
    await db.update(variants).set({ stock: v.stock }).where(eq(variants.id, v.id));
    expect(await ledger(v.id)).toHaveLength(before);
    await db.execute(sql`UPDATE variants SET stock = stock + 3 WHERE id = ${v.id}`);
    const rows = await ledger(v.id);
    expect(rows.at(-1)).toMatchObject({ delta: 3, newStock: v.stock + 3, reason: 'manual_edit', actorKind: 'system' });
    await expectAddsUp();
  });

  it('does not carry one change\'s reason into the next', async () => {
    const v = await anyVariant();
    await db.transaction(async (tx) => {
      await setStockContext(tx, { reason: 'damage_writeoff', actorKind: 'retailer', actorId: 'r1', note: 'torn' });
      await tx.update(variants).set({ stock: sql`${variants.stock} + 1` }).where(eq(variants.id, v.id));
      await setStockContext(tx, { reason: 'audit_correction', actorKind: 'admin' });
      await tx.update(variants).set({ stock: sql`${variants.stock} + 1` }).where(eq(variants.id, v.id));
    });
    const [a, b] = (await ledger(v.id)).slice(-2);
    expect(a).toMatchObject({ reason: 'damage_writeoff', actorId: 'r1', note: 'torn' });
    expect(b).toMatchObject({ reason: 'audit_correction', actorKind: 'admin', actorId: null, note: null });
  });

  it('a retailer adjustment returns the row the database wrote', async () => {
    const v = await anyVariant();
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/retailer/inventory/${v.id}/adjust`,
      headers: auth(world.retailerToken),
      payload: { delta: 2, reason: 'audit_correction' },
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(JSON.parse(res.body).data.adjustment).toMatchObject({ delta: 2, reason: 'audit_correction', actorKind: 'retailer' });
    await expectAddsUp();
  });

  it('a CSV import states itself as the source, for new and existing variants', async () => {
    const v = await anyVariant();
    const listing = (await db.query.productListings.findFirst({ where: eq(productListings.id, v.listingId) }))!;
    await db.update(variants).set({ sku: 'LEDGER-CSV-1' }).where(eq(variants.id, v.id));
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/retailer/inventory/import',
      headers: auth(world.retailerToken),
      payload: {
        rows: [
          { sku: 'LEDGER-CSV-1', stock: v.stock + 4 },
          { sku: 'LEDGER-CSV-2', productName: listing.name, attributes: 'size=XXL', pricePaise: 100_00, stock: 6 },
        ],
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    const data = JSON.parse(res.body).data;
    expect(data.createdVariants, res.body).toHaveLength(1);
    const from = { reason: 'csv_import', actorKind: 'retailer' };
    expect((await ledger(v.id)).at(-1)).toMatchObject({ ...from, delta: 4 });
    expect((await ledger(data.createdVariants[0].variantId)).at(-1)).toMatchObject({ ...from, delta: 6, newStock: 6 });
    await expectAddsUp();
  });
});
