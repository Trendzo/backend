/** GSTR-2B: import, buckets, decisions, drafts and the worksheet, against real purchase documents. */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { retailerStores } from '@/db/schema/index.js';
import { istDate } from '@/shared/time/ist.js';
import { gstinCheckChar } from '@/shared/validation/gstin.js';
import { auth, createMoneyWorld, type MoneyWorld } from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
let world: MoneyWorld;
let storeGstin: string;
const today = istDate(new Date());
const period = today.slice(0, 7);
const dmy = (iso: string) => iso.split('-').reverse().join('-');
const gstin = (state: string) => `${state}AABCU9603R1Z${gstinCheckChar(`${state}AABCU9603R1Z`)}`;
const mill = gstin('27');

beforeAll(async () => {
  app = buildApp();
  await app.ready();
  world = await createMoneyWorld(app, { posBilling: true });
  const store = (await db.query.retailerStores.findFirst({ where: eq(retailerStores.id, world.storeId) }))!;
  storeGstin = store.gstin!;
  await db.update(retailerStores).set({ stateCode: '27' }).where(eq(retailerStores.id, world.storeId));
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

async function call(method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) {
  const res = await app.inject({ method, url: `/api/v1/retailer/finance${url}`, headers: auth(world.retailerToken), ...(payload && { payload }) });
  return { status: res.statusCode, body: res.body, data: JSON.parse(res.body).data };
}
const ok = async (...args: Parameters<typeof call>) => {
  const res = await call(...args);
  expect(res.status, res.body).toBe(200);
  return res.data;
};

async function upload(file: object) {
  const boundary = 'x-itc';
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/retailer/finance/itc/imports',
    headers: { ...auth(world.retailerToken), 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="2b.json"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(file)}\r\n--${boundary}--\r\n`,
  });
  return { status: res.statusCode, body: res.body, data: JSON.parse(res.body).data };
}
const statement = (inv: object[], over: object = {}) => ({
  data: { gstin: storeGstin, rtnprd: `${period.slice(5)}${period.slice(0, 4)}`, ...over, docdata: { b2b: [{ ctin: mill, trdnm: 'Mill', inv }] } },
});
const entry = (inum: string, txval: number) => ({
  inum, dt: dmy(today), val: txval * 1.05, rev: 'N', itcavl: 'Y', items: [{ txval, cgst: txval * 0.025, sgst: txval * 0.025 }],
});

describe('GSTR-2B reconciliation', () => {
  it('buckets the month, claims only what matches, and keeps decisions over a re-upload', async () => {
    const supplier = await ok('POST', '/suppliers', { name: 'Mill', gstin: mill });
    const draft = await ok('POST', '/purchase-bills', {
      clientKey: 'itc-bill-0001', supplierId: supplier.id, supplierBillNo: 'M/1', billDate: today,
      lines: [{ expenseCategory: 'packaging', description: 'Bags', qty: 1, unitCostPaise: 1000_00, rateBp: 500 }],
    });
    await ok('POST', `/purchase-bills/${draft.id}/post`);

    expect((await upload(statement([entry('M-1', 1000)], { gstin: gstin('29') }))).status).toBe(422);
    const first = await upload(statement([entry('M-1', 1000), entry('M-2', 400)]));
    expect(first.status, first.body).toBe(200);

    let view = await ok('GET', `/itc?period=${period}`);
    const of = (no: string) => view.rows.find((r: { line?: { docNo: string } }) => r.line?.docNo === no);
    expect(of('M-1').bucket).toBe('matched');
    expect(of('M-2').bucket).toBe('missing_in_books');
    expect(view.worksheet.itcAllOther.cgstPaise).toBe(25_00);
    expect(view.worksheet.itcPending.cgstPaise).toBe(10_00);

    const made = await ok('POST', '/itc/drafts', { lineKey: of('M-2').line.key });
    expect(made).toMatchObject({ status: 'draft', supplierBillNo: 'M-2', lines: [] });
    await ok('PUT', '/itc/decisions', { lineKey: of('M-1').line.key, claim: 'deferred', note: 'goods not received' });

    expect((await upload(statement([entry('M-1', 1000), entry('M-3', 100)]))).status).toBe(200);
    view = await ok('GET', `/itc?period=${period}`);
    expect(of('M-2')).toBeUndefined();
    expect(of('M-1')).toMatchObject({ claim: 'deferred', note: 'goods not received' });
    expect(view.worksheet.itcAllOther.cgstPaise).toBe(0);
    expect(view.worksheet.itcDeferred.cgstPaise).toBe(25_00);
    expect(view.imports).toHaveLength(1);
  });

  it('rolls credit across open and filed months, taking each rupee once', async () => {
    const other = await createMoneyWorld(app, { posBilling: true });
    const mine = (await db.query.retailerStores.findFirst({ where: eq(retailerStores.id, other.storeId) }))!;
    await db.update(retailerStores).set({ stateCode: '27' }).where(eq(retailerStores.id, other.storeId));
    const before = { token: world.retailerToken, gstin: storeGstin };
    world.retailerToken = other.retailerToken;
    storeGstin = mine.gstin!;
    const ago = (n: number) => new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5)) - 1 - n, 15)).toISOString().slice(0, 10);
    const [m1, m2] = [ago(2).slice(0, 7), ago(1).slice(0, 7)];
    const rtnprd = (p: string) => `${p.slice(5)}${p.slice(0, 4)}`;
    const dated = (inum: string, txval: number, date: string) => ({ ...entry(inum, txval), dt: dmy(date) });
    const supplier = await ok('POST', '/suppliers', { name: 'Mill', gstin: mill });
    const bill = async (no: string, rupees: number, date: string) => {
      const d = await ok('POST', '/purchase-bills', {
        clientKey: `roll-bill-${no}`, supplierId: supplier.id, supplierBillNo: no, billDate: date,
        lines: [{ expenseCategory: 'packaging', description: 'Bags', qty: 1, unitCostPaise: rupees * 100, rateBp: 500 }],
      });
      await ok('POST', `/purchase-bills/${d.id}/post`);
    };
    const sheet = async (p: string) => ok('GET', `/itc?period=${p}`);
    const cgst = (v: { worksheet: { itcAllOther: { cgstPaise: number } } }) => v.worksheet.itcAllOther.cgstPaise;

    await bill('R-1', 1000, ago(2));
    expect((await upload(statement([dated('R-1', 1000, ago(2)), dated('R-2', 400, ago(2))], { rtnprd: rtnprd(m1) }))).status).toBe(200);
    expect((await upload(statement([dated('R-3', 200, ago(1))], { rtnprd: rtnprd(m2) }))).status).toBe(200);
    await bill('R-3', 200, ago(1));
    // Neither month is marked: the second takes its own only.
    expect(cgst(await sheet(m1))).toBe(25_00);
    expect(cgst(await sheet(m2))).toBe(5_00);

    await ok('PUT', '/itc/filed', { period: m1, filed: true });
    await bill('R-2', 400, ago(2));
    let view = await sheet(m2);
    expect(cgst(view)).toBe(15_00);
    expect(view.carried.map((r: { line: { docNo: string } }) => r.line.docNo)).toEqual(['R-2']);
    expect(view.worksheet.openingCredit).toEqual((await sheet(m1)).worksheet.creditCarriedForward);
    expect(cgst(await sheet(m1))).toBe(25_00);
    // The filed month's statement is closed to changes.
    expect((await upload(statement([], { rtnprd: rtnprd(m1) }))).status).toBe(409);

    await ok('PUT', '/itc/filed', { period: m1, filed: false });
    view = await sheet(m1);
    expect(view.filed).toBeNull();
    expect(cgst(view)).toBe(35_00);

    // The supplier amends R-1 downwards in the second month's statement: the first month reads as it did.
    const amended = statement([dated('R-3', 200, ago(1))], { rtnprd: rtnprd(m2) });
    Object.assign(amended.data.docdata, { b2ba: [{ ctin: mill, inv: [{ ...dated('R-1a', 800, ago(2)), oinum: 'R-1' }] }] });
    expect((await upload(amended)).status).toBe(200);
    expect(cgst(await sheet(m1))).toBe(35_00);

    world.retailerToken = before.token;
    storeGstin = before.gstin;
  });

  it('files months in order and will not replace a filed statement', async () => {
    const lastMonth = new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5)) - 2, 15)).toISOString().slice(0, 7);
    // The only statement is this month's, and a month that is not over cannot be filed.
    expect((await call('PUT', '/itc/filed', { period, filed: true })).status).toBe(422);
    expect((await call('PUT', '/itc/filed', { period: lastMonth, filed: true })).status).toBe(409);
  });

  it('links a document to one line only', async () => {
    const view = await ok('GET', `/itc?period=${period}`);
    const [a, b] = view.rows.filter((r: { line: unknown }) => r.line);
    const link = { kind: 'purchase_bill', id: view.rows.find((r: { doc: unknown }) => r.doc).doc.id };
    await ok('PUT', '/itc/decisions', { lineKey: a.line.key, link });
    expect((await call('PUT', '/itc/decisions', { lineKey: b.line.key, link })).status).toBe(409);
  });
});
