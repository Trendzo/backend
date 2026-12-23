/**
 * The counter's sale write path: idempotency, held-bill finalise, the GST slab on the price actually charged,
 * discount allocation, tender rules, the invoice matching what the customer paid, and customer records.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { invoices, posCustomers, posSales, variants } from '@/db/schema/index.js';
import { raceAll } from './helpers/money-kit.js';
import {
  addVariant,
  idemKey,
  makePosWorld,
  posCall,
  posData,
  posError,
  sell,
  sellRaw,
  validGstin,
  type PosWorld,
} from './helpers/pos-kit.js';

let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

const stockOf = async (variantId: string) =>
  (await db.query.variants.findFirst({ where: eq(variants.id, variantId) }))!.stock;

const hold = (w: PosWorld, lines = [{ variantId: w.variantId, qty: 1 }]) =>
  posCall(w, w.owner.token, 'POST', '/sales/hold', { idempotencyKey: idemKey(), lines });

describe('idempotency', () => {
  it('a replay answers with the real invoice number of the first call', async () => {
    const w = await makePosWorld(app);
    const key = idemKey();
    const first = await sell(w, { key });
    const again = posData(await sellRaw(w, { key }));
    expect(again.alreadyExisted).toBe(true);
    expect(again.saleId).toBe(first.saleId);
    expect(again.invoiceNumber).toBe(first.invoiceNumber);
    expect(first.invoiceNumber).toMatch(/^POS\/\d{4}\/\d{6}$/);
  });

  it('the key is the store\'s own: another store using the same key rings its own sale', async () => {
    const a = await makePosWorld(app);
    const b = await makePosWorld(app);
    const key = idemKey();
    const sa = await sell(a, { key });
    const sb = await sell(b, { key });
    expect(sb.saleId).not.toBe(sa.saleId);
    expect((await db.query.posSales.findFirst({ where: eq(posSales.id, sb.saleId) }))?.storeId).toBe(b.storeId);
  });

  it('a key reused for a different bill is a conflict, not a replay', async () => {
    const w = await makePosWorld(app);
    const key = idemKey();
    await sell(w, { key });
    const other = await sellRaw(w, { key, lines: [{ variantId: w.variantId, qty: 2 }] });
    expect(other.statusCode).toBe(409);
    expect(posError(other).code).toBe('idempotency_conflict');
  });

  it('five identical calls at once: one sale, one invoice, one stock decrement, five identical answers', async () => {
    const w = await makePosWorld(app, { stock: 10 });
    const key = idemKey();
    const { fulfilled } = await raceAll(5, () => sellRaw(w, { key }));
    expect(fulfilled.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
    expect(new Set(fulfilled.map((r) => posData(r).saleId)).size).toBe(1);
    expect(new Set(fulfilled.map((r) => posData(r).invoiceNumber)).size).toBe(1);
    expect(await stockOf(w.variantId)).toBe(9);
    const rows = await db.query.posSales.findMany({ where: eq(posSales.storeId, w.storeId) });
    expect(rows).toHaveLength(1);
  });
});

describe('held bills', () => {
  it('two terminals finalising the same held bill: one sale, one invoice, stock taken once', async () => {
    const w = await makePosWorld(app, { stock: 10 });
    const held = posData(await hold(w)).saleId as string;
    const { fulfilled } = await raceAll(4, () => sellRaw(w, { holdSaleId: held }));
    const codes = fulfilled.map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 409, 409, 409]);
    expect(await stockOf(w.variantId)).toBe(9);
    const invs = await db.query.invoices.findMany({ where: eq(invoices.posSaleId, held) });
    expect(invs).toHaveLength(1);
  });

  it('a refused finalise leaves the stock alone (the bill is checked before anything moves)', async () => {
    const w = await makePosWorld(app, { stock: 10 });
    const held = posData(await hold(w)).saleId as string;
    await sell(w, { holdSaleId: held });
    const again = await sellRaw(w, { holdSaleId: held });
    expect(again.statusCode).toBe(409);
    expect(await stockOf(w.variantId)).toBe(9);
  });

  it('another store\'s held bill cannot be finalised', async () => {
    const a = await makePosWorld(app);
    const b = await makePosWorld(app, { stock: 10 });
    const held = posData(await hold(a)).saleId as string;
    const res = await sellRaw(b, { holdSaleId: held });
    expect(res.statusCode).toBe(404);
    expect(await stockOf(b.variantId)).toBe(10);
  });
});

describe('pricing', () => {
  it('refuses an item with no price and a bill with nothing to pay', async () => {
    const w = await makePosWorld(app);
    const free = await addVariant(w, 0);
    const res = await sellRaw(w, { lines: [{ variantId: free.variantId, qty: 1 }] });
    expect(res.statusCode).toBe(422);
    expect(await stockOf(free.variantId)).toBe(100);

    const whole = await sellRaw(w, { billDiscountPaise: 50_000 });
    expect(whole.statusCode).toBe(422);
    expect(await stockOf(w.variantId)).toBe(100);
  });

  it('allocates a bill discount without a negative line, even over a fully discounted one', async () => {
    const w = await makePosWorld(app, { pricePaise: 10_000 });
    const b = await addVariant(w, 10_000);
    const c = await addVariant(w, 10_000);
    const quote = await posCall(w, w.owner.token, 'POST', '/quote', {
      lines: [
        { variantId: w.variantId, qty: 1 },
        { variantId: b.variantId, qty: 1 },
        { variantId: c.variantId, qty: 1, lineDiscountPaise: 10_000 },
      ],
      billDiscountPaise: 1,
    });
    const q = posData(quote);
    expect(q.billDiscountPaise).toBe(1);
    for (const l of q.lines) {
      expect(l.taxableValuePaise).toBeGreaterThanOrEqual(0);
      expect(l.netLinePaise).toBeGreaterThanOrEqual(0);
    }
    expect(q.lines[2].billDiscountAllocPaise).toBe(0);
    expect(q.lines.reduce((s: number, l: { billDiscountAllocPaise: number }) => s + l.billDiscountAllocPaise, 0)).toBe(1);
  });

  const rateFor = async (w: PosWorld, pricePaise: number, qty: number, lineDiscountPaise = 0, mode?: 'tax_exclusive') => {
    const v = await addVariant(w, pricePaise);
    const res = await posCall(w, w.owner.token, 'POST', '/quote', {
      lines: [{ variantId: v.variantId, qty, ...(lineDiscountPaise && { lineDiscountPaise }) }],
      ...(mode && { pricingMode: mode }),
    });
    expect(res.statusCode, res.body).toBe(200);
    return posData(res).lines[0].gstRateBp as number;
  };

  it('tests the 5% / 18% slab on the price charged per piece after the shop\'s own discount (Q12)', async () => {
    const w = await makePosWorld(app);
    // Tax-inclusive: the slab is tested on the price before GST at the 5% rate.
    expect(await rateFor(w, 260_000, 1)).toBe(500); // 2,600 incl. -> 2,476 before GST
    expect(await rateFor(w, 270_000, 1)).toBe(1800); // 2,700 incl. -> 2,571
    expect(await rateFor(w, 270_000, 1, 30_000)).toBe(500); // 2,700 less 300 discount = 2,400 charged
    expect(await rateFor(w, 270_000, 2, 100_000)).toBe(500); // 2 x 2,700 less 1,000 = 2,200 per piece
    expect(await rateFor(w, 280_000, 1)).toBe(1800); // the band where 5% and 18% disagree: tested at 5% first
    // Tax-exclusive: the price is already before GST.
    expect(await rateFor(w, 250_000, 1, 0, 'tax_exclusive')).toBe(500);
    expect(await rateFor(w, 250_001, 1, 0, 'tax_exclusive')).toBe(1800);
  });
});

describe('tenders', () => {
  it('turns every bad tender into a clear 4xx and takes nothing', async () => {
    const w = await makePosWorld(app);
    const lines = [{ variantId: w.variantId, qty: 1 }];
    const payable = posData(await posCall(w, w.owner.token, 'POST', '/quote', { lines })).payablePaise as number;
    const bad: Array<{ name: string; tenders: object[] }> = [
      { name: 'short cash', tenders: [{ method: 'cash', amountPaise: payable, tenderedPaise: payable - 1 }] },
      { name: 'card over-tendered', tenders: [{ method: 'card', amountPaise: payable, tenderedPaise: payable + 100 }] },
      { name: 'zero-amount leg', tenders: [{ method: 'cash', amountPaise: payable }, { method: 'upi', amountPaise: 0 }] },
      { name: 'does not add up', tenders: [{ method: 'upi', amountPaise: payable - 100 }] },
    ];
    for (const b of bad) {
      const res = await posCall(w, w.owner.token, 'POST', '/sales', { idempotencyKey: idemKey(), lines, tenders: b.tenders });
      expect(res.statusCode, `${b.name}: ${res.body}`).toBeGreaterThanOrEqual(400);
      expect(res.statusCode, `${b.name}: ${res.body}`).toBeLessThan(500);
    }
    expect(await stockOf(w.variantId)).toBe(100);
  });

  it('gives change for cash over-tendered, and for no other method', async () => {
    const w = await makePosWorld(app);
    const lines = [{ variantId: w.variantId, qty: 1 }];
    const payable = posData(await posCall(w, w.owner.token, 'POST', '/quote', { lines })).payablePaise as number;
    const res = await posCall(w, w.owner.token, 'POST', '/sales', {
      idempotencyKey: idemKey(),
      lines,
      tenders: [{ method: 'cash', amountPaise: payable, tenderedPaise: payable + 5_000 }],
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(posData(res).changePaise).toBe(5_000);
  });
});

describe('the invoice is what the customer paid', () => {
  it('carries the rupee round-off, so its total is the amount tendered', async () => {
    const w = await makePosWorld(app, { pricePaise: 104_937 }); // 1,049.37: not a whole rupee
    const { saleId, payablePaise } = await sell(w);
    const sale = (await db.query.posSales.findFirst({ where: eq(posSales.id, saleId) }))!;
    const inv = (await db.query.invoices.findFirst({ where: eq(invoices.posSaleId, saleId) }))!;
    expect(sale.roundOffPaise).not.toBe(0);
    expect(inv.roundOffPaise).toBe(sale.roundOffPaise);
    expect(inv.grandTotalPaise).toBe(payablePaise);
    expect(payablePaise % 100).toBe(0);
  });
});

describe('customers', () => {
  it('refuses a customer id that is not this store\'s', async () => {
    const a = await makePosWorld(app);
    const b = await makePosWorld(app);
    const sold = await sell(a, { customer: { name: 'Asha', phone: '9876500001' } });
    const theirs = (await db.query.posSales.findFirst({ where: eq(posSales.id, sold.saleId) }))!.customerId!;
    const res = await sellRaw(b, { customer: { id: theirs } });
    expect(res.statusCode).toBe(404);
    expect(await stockOf(b.variantId)).toBe(100);
  });

  it('keeps one profile per phone however it is typed, and snapshots what each sale was told', async () => {
    const w = await makePosWorld(app);
    const one = await sell(w, { customer: { name: 'Asha', phone: '98765 00002' } });
    const two = await sell(w, { customer: { name: 'Asha K', phone: '+91 9876500002' } });
    const rows = await db.query.posCustomers.findMany({ where: eq(posCustomers.storeId, w.storeId) });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.phone).toBe('+919876500002');
    const sales = await db.query.posSales.findMany({ where: eq(posSales.storeId, w.storeId) });
    expect(new Set(sales.map((s) => s.customerId)).size).toBe(1);
    expect(sales.find((s) => s.id === one.saleId)?.customerNameSnap).toBe('Asha');
    expect(sales.find((s) => s.id === two.saleId)?.customerNameSnap).toBe('Asha K');
  });

  it('refuses a GSTIN that is mistyped, and treats an empty one as no GSTIN', async () => {
    const w = await makePosWorld(app);
    const typo = await sellRaw(w, { customer: { name: 'Shop', gstin: '29AAACC1206D1ZX', address: '1 MG Road' } });
    expect(typo.statusCode).toBe(422);
    const blank = await sell(w, { customer: { name: 'Walk in', phone: '', gstin: '' } });
    const inv = (await db.query.invoices.findFirst({ where: eq(invoices.posSaleId, blank.saleId) }))!;
    expect(inv.consumerGstinSnap).toBeNull();
    expect(inv.taxSplitKind).toBe('intra_state');
  });

  it('a registered buyer needs an address, and is invoiced inter-state when the GSTIN is of another state', async () => {
    const w = await makePosWorld(app);
    const gstin = validGstin('29');
    const noAddress = await sellRaw(w, { customer: { name: 'Shop', gstin } });
    expect(noAddress.statusCode).toBe(422);
    const sold = await sell(w, { customer: { name: 'Shop', gstin, address: '12 MG Road, Bengaluru' } });
    const inv = (await db.query.invoices.findFirst({ where: eq(invoices.posSaleId, sold.saleId) }))!;
    expect(inv.taxSplitKind).toBe('inter_state');
    expect(inv.placeOfSupply).toBe('29');
    expect(inv.consumerBillingAddressSnap).toBe('12 MG Road, Bengaluru');
    expect(inv.consumerGstinSnap).toBe(gstin);
    const sale = (await db.query.posSales.findFirst({ where: and(eq(posSales.id, sold.saleId)) }))!;
    expect(sale.igstPaise).toBe(sale.taxPaise);
  });
});
