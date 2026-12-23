/** Suppliers, purchase bills and returns: stock and cost move once, to the paisa, and only for this store. */
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import {
  inventoryAdjustments,
  productListings,
  purchaseBills,
  retailerAccounts,
  retailerStores,
  variantCosts,
  variants,
} from '@/db/schema/index.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { newId } from '@/shared/ids.js';
import { costAfterReceipt, costAfterReturn } from '@/shared/inventory/cost.js';
import { gstinCheckChar } from '@/shared/validation/gstin.js';
import { auth, createMoneyWorld, uniquePhone, type MoneyWorld } from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
let world: MoneyWorld;
let storeState: string;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
  world = await createMoneyWorld(app);
  storeState = '27';
  await db.update(retailerStores).set({ stateCode: storeState }).where(eq(retailerStores.id, world.storeId));
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

let seq = 0;
const key = () => `purchase-test-${++seq}`;
const gstin = (state: string) => {
  const first14 = `${state}ABCDE${String(1000 + ++seq)}F1Z`;
  return first14 + gstinCheckChar(first14);
};

async function call(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object, token = world.retailerToken) {
  const res = await app.inject({ method, url: `/api/v1/retailer${url}`, headers: auth(token), ...(payload && { payload }) });
  return { status: res.statusCode, body: res.body, data: JSON.parse(res.body).data };
}
const ok = async (...args: Parameters<typeof call>) => {
  const res = await call(...args);
  expect(res.status, res.body).toBe(200);
  return res.data;
};

const supplier = (state = storeState, extra: object = {}) =>
  ok('POST', '/finance/suppliers', { name: `Mill ${++seq}`, gstin: gstin(state), ...extra });

async function freshVariant(stock = 0) {
  const base = (await db.select().from(variants).where(eq(variants.storeId, world.storeId)).limit(1))[0]!;
  const id = newId('var');
  await db.insert(variants).values({
    ...base,
    id,
    sku: `PUR-${++seq}`,
    barcode: null,
    attributes: { size: `p${seq}` },
    attributesLabel: `p${seq}`,
    stock,
    reserved: 0,
  });
  return id;
}
const stockAndCost = async (variantId: string) => ({
  stock: (await db.query.variants.findFirst({ where: eq(variants.id, variantId) }))!.stock,
  cost: (await db.query.variantCosts.findFirst({ where: eq(variantCosts.variantId, variantId) }))?.costPaise ?? null,
});

const goods = (variantId: string, qty: number, unitCostPaise: number, rateBp = 500) => ({
  variantId,
  description: 'Kurta',
  qty,
  unitCostPaise,
  rateBp,
});

async function draft(supplierId: string | null, lines: object[], extra: object = {}) {
  return ok('POST', '/finance/purchase-bills', {
    clientKey: key(),
    supplierId,
    supplierBillNo: `B-${++seq}`,
    billDate: '2026-04-10',
    lines,
    ...extra,
  });
}
const posted = async (...args: Parameters<typeof draft>) =>
  ok('POST', `/finance/purchase-bills/${(await draft(...args)).id}/post`);

const giveBack = (bill: { id: string }, lines: Array<{ billLineId: string; qty: number }>, clientKey = key()) =>
  call('POST', `/finance/purchase-bills/${bill.id}/returns`, { clientKey, returnDate: '2026-04-12', lines });

describe('weighted average cost', () => {
  it('averages receipts, keeps the average on returns, and takes the new cost when there is none', () => {
    expect(costAfterReceipt(0, 900, 4, 40_000)).toBe(10_000);
    expect(costAfterReceipt(5, null, 4, 40_000)).toBe(10_000);
    expect(costAfterReceipt(10, 100, 10, 2_000)).toBe(150);
    expect(costAfterReturn(20, 150, 10, 2_000)).toBe(100);
    expect(costAfterReturn(3, 150, 3, 450)).toBe(150);
    expect(costAfterReturn(3, 10, 2, 100)).toBe(10);
  });
});

describe('suppliers', () => {
  it('takes the state from the GSTIN and refuses the same GSTIN twice', async () => {
    const g = gstin('29');
    const made = await ok('POST', '/finance/suppliers', { name: 'A', gstin: g });
    expect(made.stateCode).toBe('29');
    const again = await call('POST', '/finance/suppliers', { name: 'B', gstin: g });
    expect(again.status, again.body).toBe(409);
  });

  it('will not bill against an archived supplier', async () => {
    const s = await supplier();
    await ok('PATCH', `/finance/suppliers/${s.id}`, { archived: true });
    const res = await call('POST', '/finance/purchase-bills', { clientKey: key(), supplierId: s.id, lines: [] });
    expect(res.status, res.body).toBe(409);
  });
});

describe('purchase bills', () => {
  it('moves stock and average cost when posted, not before', async () => {
    const v = await freshVariant(10);
    await db.insert(variantCosts).values({ variantId: v, costPaise: 100_00 });
    const s = await supplier();
    const bill = await draft(s.id, [
      goods(v, 6, 200_00),
      goods(v, 4, 200_00),
      { expenseCategory: 'freight', description: 'Transport', rateBp: 0, qty: 1, unitCostPaise: 500_00 },
    ]);
    expect(await stockAndCost(v)).toEqual({ stock: 10, cost: 100_00 });
    expect(bill).toMatchObject({ taxablePaise: 2500_00, cgstPaise: 50_00, sgstPaise: 50_00, igstPaise: 0, payablePaise: 2600_00 });

    const done = await ok('POST', `/finance/purchase-bills/${bill.id}/post`);
    expect(done.status).toBe('posted');
    expect(await stockAndCost(v)).toEqual({ stock: 20, cost: 150_00 });
    const rows = await db.select().from(inventoryAdjustments)
      .where(and(eq(inventoryAdjustments.refId, bill.id), eq(inventoryAdjustments.reason, 'purchase_receipt')));
    expect(rows.map((r) => r.delta)).toEqual([10]);
  });

  it('charges IGST for a supplier in another state, and keeps tax in cost only when it cannot be claimed', async () => {
    const v = await freshVariant();
    const s = await supplier(storeState === '29' ? '27' : '29');
    const bill = await posted(s.id, [{ ...goods(v, 2, 100_00), itcStatus: 'ineligible' }]);
    expect(bill).toMatchObject({ igstPaise: 10_00, cgstPaise: 0, taxSplit: 'inter_state' });
    expect(await stockAndCost(v)).toEqual({ stock: 2, cost: 105_00 });
  });

  it('takes the printed total as round-off within a rupee, and no further', async () => {
    const s = await supplier();
    const line = { expenseCategory: 'supplies', description: 'Tags', rateBp: 0, qty: 1, unitCostPaise: 999_50 };
    const bill = await posted(s.id, [line], { statedTotalPaise: 1000_00 });
    expect(bill).toMatchObject({ roundOffPaise: 50, totalPaise: 1000_00 });
    const res = await call('POST', '/finance/purchase-bills', { clientKey: key(), supplierId: s.id, statedTotalPaise: 1002_00, lines: [line] });
    expect(res.status, res.body).toBe(422);
  });

  it('owes the supplier no tax under reverse charge, and lets an unregistered one charge none', async () => {
    const unregistered = await ok('POST', '/finance/suppliers', { name: 'Tailor' });
    const line = { expenseCategory: 'repairs', description: 'Stitching', qty: 1, unitCostPaise: 1000_00, rateBp: 1800 };
    const refused = await call('POST', '/finance/purchase-bills', { clientKey: key(), supplierId: unregistered.id, lines: [line] });
    expect(refused.status, refused.body).toBe(422);
    const bill = await posted(unregistered.id, [line], { reverseCharge: true });
    expect(bill).toMatchObject({ totalPaise: 1180_00, payablePaise: 1000_00 });
  });

  it('keeps an unentered GST rate as unentered, and will not post it as nil', async () => {
    const s = await supplier();
    const v = await freshVariant();
    const { rateBp: _unread, ...line } = goods(v, 2, 100_00);
    const made = await draft(s.id, [line]);
    expect(made.lines[0].rateBp).toBeNull();
    const refused = await call('POST', `/finance/purchase-bills/${made.id}/post`);
    expect(refused.status, refused.body).toBe(422);
    expect(refused.body).toContain('GST rate');
  });

  it('posts once when asked twice at once', async () => {
    const v = await freshVariant();
    const bill = await draft((await supplier()).id, [goods(v, 3, 100_00)]);
    const url = `/finance/purchase-bills/${bill.id}/post`;
    const results = await Promise.all([call('POST', url), call('POST', url)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await stockAndCost(v)).stock).toBe(3);
  });

  it('freezes a posted bill, in the API and in the database', async () => {
    const v = await freshVariant();
    const s = await supplier();
    const bill = await posted(s.id, [goods(v, 1, 100_00)]);
    const edit = await call('PUT', `/finance/purchase-bills/${bill.id}`, { supplierId: s.id, lines: [] });
    expect(edit.status).toBe(409);
    await expect(db.update(purchaseBills).set({ note: 'x' }).where(eq(purchaseBills.id, bill.id))).rejects.toThrow();
    await expect(db.execute(sql`DELETE FROM purchase_bill_lines WHERE bill_id = ${bill.id}`)).rejects.toThrow();
    expect((await call('POST', `/finance/purchase-bills/${bill.id}/cancel`)).status).toBe(409);
  });

  it('refuses a supplier bill number already entered, and repeats a retried request', async () => {
    const s = await supplier();
    const body = { clientKey: key(), supplierId: s.id, supplierBillNo: 'inv/001', billDate: '2026-04-10', lines: [] };
    const first = await ok('POST', '/finance/purchase-bills', body);
    expect((await ok('POST', '/finance/purchase-bills', body)).id).toBe(first.id);
    const dup = await call('POST', '/finance/purchase-bills', { ...body, clientKey: key(), supplierBillNo: 'INV-001' });
    expect(dup.status, dup.body).toBe(409);
    const nextYear = await call('POST', '/finance/purchase-bills', { ...body, clientKey: key(), billDate: '2025-04-10' });
    expect(nextYear.status, nextYear.body).toBe(200);
  });

  it('keeps one store out of another\'s products, and floor staff out of bills', async () => {
    const other = await createMoneyWorld(app);
    const v = await freshVariant();
    const theirs = await call('POST', '/finance/purchase-bills', { clientKey: key(), lines: [goods(v, 1, 1, 0)] }, other.retailerToken);
    expect(theirs.status, theirs.body).toBe(404);
    const id = newId('ret');
    await db.insert(retailerAccounts).values({
      id, storeId: world.storeId, email: `${id}@test.example`, phone: uniquePhone(), passwordHash: 'x', ownerName: 'Floor', subRole: 'staff', status: 'active',
    });
    const staff = signAccessToken({ sub: id, kind: 'retailer', subRole: 'staff' });
    expect((await call('GET', '/finance/purchase-bills', undefined, staff)).status).toBe(403);
  });

  it('will not let a billed product be hard-deleted', async () => {
    const v = await freshVariant();
    await posted((await supplier()).id, [goods(v, 1, 100_00)]);
    await expect(db.delete(variants).where(eq(variants.id, v))).rejects.toThrow();
    const { listingId } = (await db.query.variants.findFirst({ where: eq(variants.id, v) }))!;
    await db.update(productListings).set({ status: 'draft' }).where(eq(productListings.id, listingId));
    const res = await call('DELETE', `/variants/${v}`);
    expect(res.status, res.body).toBe(409);
    expect(JSON.parse(res.body).error.code).toBe('variant_billed');
  });

  it('refuses an unpriced placeholder, and lets go of the products of a cancelled draft', async () => {
    const s = await supplier();
    const v = await freshVariant();
    await db.update(variants).set({ pricePaise: 0 }).where(eq(variants.id, v));
    const unpriced = await call('POST', '/finance/purchase-bills', { clientKey: key(), supplierId: s.id, lines: [goods(v, 1, 100)] });
    expect(unpriced.status, unpriced.body).toBe(422);
    await db.update(variants).set({ pricePaise: 500_00 }).where(eq(variants.id, v));
    const bill = await draft(s.id, [goods(v, 1, 100_00)]);
    await ok('POST', `/finance/purchase-bills/${bill.id}/cancel`);
    await db.delete(variants).where(eq(variants.id, v));
  });
});

describe('state of the store', () => {
  it('follows its GSTIN when the state was typed as letters', async () => {
    const own = gstin('27');
    await db.update(retailerStores).set({ stateCode: 'MH', gstin: own }).where(eq(retailerStores.id, world.storeId));
    const line = { expenseCategory: 'supplies', description: 'Bags', qty: 1, unitCostPaise: 100_00, rateBp: 1800 };
    const bill = await posted((await supplier('27')).id, [line]);
    expect(bill).toMatchObject({ taxSplit: 'intra_state', cgstPaise: 9_00, igstPaise: 0 });
    await db.update(retailerStores).set({ stateCode: storeState }).where(eq(retailerStores.id, world.storeId));
  });
});

describe('purchase returns', () => {
  it('adds partial returns up to the bill exactly, then lets the number be entered again', async () => {
    const v = await freshVariant();
    const s = await supplier();
    const bill = await posted(s.id, [goods(v, 3, 66_67)], { supplierBillNo: 'R-1', statedTotalPaise: 210_00 });
    const line = bill.lines[0].id;
    const k = key();
    expect((await giveBack(bill, [{ billLineId: line, qty: 1 }], k)).status).toBe(200);
    const replay = await giveBack(bill, [{ billLineId: line, qty: 1 }], k);
    expect(replay.data.returns).toHaveLength(1);
    expect((await stockAndCost(v)).stock).toBe(2);

    const tooMany = await giveBack(bill, [{ billLineId: line, qty: 3 }]);
    expect(tooMany.status, tooMany.body).toBe(422);

    const rest = await giveBack(bill, [{ billLineId: line, qty: 2 }]);
    expect(rest.status, rest.body).toBe(200);
    expect(rest.data.status).toBe('reversed');
    const total = (f: string) => rest.data.returns.reduce((n: number, r: Record<string, number>) => n + r[f]!, 0);
    expect(total('taxablePaise')).toBe(bill.taxablePaise);
    expect(total('totalPaise')).toBe(bill.totalPaise);
    expect(total('payableReductionPaise')).toBe(bill.payablePaise);
    expect(rest.data.returns[0].number).toMatch(/^PRN\/\d{4}\/\d{6}$/);
    expect((await stockAndCost(v)).stock).toBe(0);

    const again = await call('POST', '/finance/purchase-bills', { clientKey: key(), supplierId: s.id, supplierBillNo: 'R-1', billDate: '2026-04-10', lines: [] });
    expect(again.status, again.body).toBe(200);
  });

  it('cannot send back goods already sold or reserved', async () => {
    const v = await freshVariant();
    const bill = await posted((await supplier()).id, [goods(v, 2, 100_00)]);
    await db.update(variants).set({ reserved: 1 }).where(eq(variants.id, v));
    const res = await giveBack(bill, [{ billLineId: bill.lines[0].id, qty: 2 }]);
    expect(res.status, res.body).toBe(409);
    expect((await stockAndCost(v)).stock).toBe(2);
  });
});
