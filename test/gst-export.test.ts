/** The CA export pack: what one run stores, who may make it, and what it refuses. */
import { createHash } from 'node:crypto';
import ExcelJS from 'exceljs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { exportRuns, invoiceLines, invoices, productListings, retailerStores, variants } from '@/db/schema/index.js';
import { memoryObjects } from '@/shared/storage/drivers/memory.driver.js';
import { newId } from '@/shared/ids.js';
import { bearer, makeAccount, makeStore } from './helpers/retailer-fixtures.js';
import { validGstin } from './helpers/pos-kit.js';
import { auth, createMoneyWorld, data, driveToDelivered, placeOrder, retireOutboxBacklog } from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
beforeEach(retireOutboxBacklog);

/** The kit's product has no HSN; a filed return needs one. */
async function giveHsn(variantId: string) {
  const [v] = await db.select().from(variants).where(eq(variants.id, variantId));
  await db.update(productListings).set({ hsn: '6109' }).where(eq(productListings.id, v!.listingId));
}
const month = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 7);
const exportsUrl = '/api/v1/retailer/reports/gst/exports';
const generate = (token: string, period: string) => app.inject({ method: 'POST', url: exportsUrl, headers: auth(token), payload: { period } });

describe('the retailer export pack', () => {
  it('stores the portal JSON and the registers, lists them, and keeps earlier runs', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, { qty: 2 });
    await driveToDelivered(world, orderId);

    const blocked = await generate(world.retailerToken, month());
    expect(blocked.statusCode, blocked.body).toBe(409);
    await giveHsn(world.variantId);
    const res = await generate(world.retailerToken, month());
    expect(res.statusCode, res.body).toBe(200);
    const run = data(res) as { id: string; files: { name: string; sha256: string; downloadUrl: string }[] };
    expect(run.files.map((f) => f.name)).toEqual([`gstr1-${month()}.json`, `ca-pack-${month()}.xlsx`, `tally-${month()}.xml`]);

    const [row] = await db.select().from(exportRuns).where(eq(exportRuns.id, run.id));
    for (const file of row!.files) {
      const stored = memoryObjects.get(file.key)!;
      expect(createHash('sha256').update(stored.body).digest('hex')).toBe(file.sha256);
    }
    const json = JSON.parse(memoryObjects.get(row!.files[0]!.key)!.body.toString('utf8'));
    expect(json.supeco.clttx).toHaveLength(1);
    expect(json.b2cs[0].typ).toBe('E');

    const book = new ExcelJS.Workbook();
    await book.xlsx.load(memoryObjects.get(row!.files[1]!.key)!.body as unknown as ArrayBuffer);
    expect(book.worksheets.map((s) => s.name)).toEqual(['Sales', 'Credit notes', 'B2B', 'B2CL', 'B2CS', 'CDNR', 'CDNUR', 'HSN B2B', 'HSN B2C', 'Documents', 'Marketplace', 'Purchases', 'Purchase returns', 'ClosetX commission', 'Expenses', 'Outstanding']);
    expect(String(book.getWorksheet('Sales')!.getRow(1).getCell(1).value)).toContain('prepared for review');
    expect(book.getWorksheet('Sales')!.rowCount).toBe(3);

    await generate(world.retailerToken, month());
    const list = data(await app.inject({ method: 'GET', url: exportsUrl, headers: auth(world.retailerToken) })) as { id: string }[];
    expect(list).toHaveLength(2);
    expect(list.map((r) => r.id)).toContain(run.id);
  });

  it('snapshots the unit on each invoice line, from the listing when it says', async () => {
    const world = await createMoneyWorld(app);
    const [v] = await db.select().from(variants).where(eq(variants.id, world.variantId));
    await db.update(productListings).set({ uqc: 'SET' }).where(eq(productListings.id, v!.listingId));
    const { orderId } = await placeOrder(world, {});
    await driveToDelivered(world, orderId);
    const [invoice] = await db.select().from(invoices).where(eq(invoices.orderId, orderId));
    const [line] = await db.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, invoice!.id));
    expect(line!.uqc).toBe('SET');
  });

  it('gives an empty period a nil return', async () => {
    const world = await createMoneyWorld(app);
    const res = await generate(world.retailerToken, '2030-Q2');
    expect(res.statusCode, res.body).toBe(200);
  });

  it('refuses a period whose documents carry another GSTIN than the store now has', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    await driveToDelivered(world, orderId);
    await giveHsn(world.variantId);
    const [invoice] = await db.select().from(invoices).where(eq(invoices.orderId, orderId));
    await db.update(retailerStores).set({ gstin: validGstin('27') }).where(eq(retailerStores.id, invoice!.storeId));
    const res = await generate(world.retailerToken, month());
    expect(res.statusCode, res.body).toBe(409);
    expect(res.body).toContain('different GSTIN');
  });

  it('is not for staff', async () => {
    const storeId = await makeStore();
    const staff = await makeAccount(storeId, 'staff');
    expect((await app.inject({ method: 'POST', url: exportsUrl, headers: bearer(staff.token), payload: { period: month() } })).statusCode).toBe(403);
  });

  it('lets the admin export ClosetX\'s own return', async () => {
    const world = await createMoneyWorld(app);
    const url = '/api/v1/admin/gst-exports';
    const res = await app.inject({ method: 'POST', url, headers: auth(world.adminToken), payload: { period: '2031-04' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(data(await app.inject({ method: 'GET', url, headers: auth(world.adminToken) })).length).toBeGreaterThan(0);
  });
});

describe('a business buyer in the app', () => {
  it('gets a B2B invoice from the group checkout the app uses, and it files as B2B', async () => {
    const world = await createMoneyWorld(app);
    await giveHsn(world.variantId);
    const buyerGstin = validGstin('27');
    const res = await app.inject({
      method: 'POST', url: '/api/v1/consumer/checkout/group', headers: auth(world.consumerToken),
      payload: { items: [{ variantId: world.variantId, qty: 1 }], deliveryMethod: 'standard', paymentMethod: 'cod', addressId: world.addressId, buyerGstin, idempotencyKey: newId('idem') },
    });
    expect(res.statusCode, res.body).toBe(200);
    const orderId = (data(res) as { orders: { orderId: string }[] }).orders[0]!.orderId;
    await driveToDelivered(world, orderId);
    const [invoice] = await db.select().from(invoices).where(eq(invoices.orderId, orderId));
    expect(invoice!.consumerGstinSnap).toBe(buyerGstin);
    const run = data(await generate(world.retailerToken, month())) as { id: string };
    const [row] = await db.select().from(exportRuns).where(eq(exportRuns.id, run.id));
    const json = JSON.parse(memoryObjects.get(row!.files[0]!.key)!.body.toString('utf8'));
    expect(json.b2b[0].ctin).toBe(buyerGstin);
  });
});
