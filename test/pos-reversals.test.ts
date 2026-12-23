/**
 * Taking a counter sale back: returns, exchanges and voids copy the original's tax split, refund exactly what the
 * customer paid (round-off included, to the paisa over any number of partial returns), and answer to the drawer.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { creditNotes, invoices, posSales, subRolePermissionOverrides } from '@/db/schema/index.js';
import { loadGstFacts } from '@/shared/invoicing/gstr1.js';
import { raceAll } from './helpers/money-kit.js';
import {
  addVariant,
  getSale,
  dayClose,
  idemKey,
  makePosWorld,
  posCall,
  posData,
  posError,
  sell,
  validGstin,
  type PosWorld,
} from './helpers/pos-kit.js';

let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterEach(async () => {
  await db.delete(subRolePermissionOverrides).where(and(eq(subRolePermissionOverrides.scope, 'retailer'), eq(subRolePermissionOverrides.subRole, 'staff'), eq(subRolePermissionOverrides.action, 'pos.refund')));
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

const noteFor = async (saleId: string) => {
  const sale = (await db.query.posSales.findFirst({ where: eq(posSales.id, saleId) }))!;
  return db.query.creditNotes.findMany({ where: eq(creditNotes.parentInvoiceId, sale.invoiceId!) });
};

/** Ask the server what returning `qty` of the sale's first line refunds, then do it. */
async function giveBack(w: PosWorld, saleId: string, qty: number, o: { method?: 'cash' | 'card' | 'upi'; token?: string; key?: string } = {}) {
  const token = o.token ?? w.owner.token;
  const item = (await getSale(w, saleId, token)).items[0]!;
  const lines = [{ originalSaleItemId: item.id, qty }];
  const q = await posCall(w, token, 'POST', `/sales/${saleId}/returns/quote`, { lines });
  expect(q.statusCode, q.body).toBe(200);
  const refundPaise = posData(q).refundPaise as number;
  const res = await posCall(w, token, 'POST', `/sales/${saleId}/returns`, {
    idempotencyKey: o.key ?? idemKey(),
    reason: 'size',
    lines,
    refundTenders: [{ method: o.method ?? 'cash', amountPaise: refundPaise }],
  });
  return { res, refundPaise };
}

describe('a return keeps the original\'s tax split', () => {
  it('against an inter-state B2B sale it reverses IGST on the sale row and the credit note, never CGST/SGST', async () => {
    const w = await makePosWorld(app);
    const sold = await sell(w, {
      customer: { name: 'Shop', gstin: validGstin('29'), address: '12 MG Road, Bengaluru' },
    });
    const { res } = await giveBack(w, sold.saleId, 1);
    expect(res.statusCode, res.body).toBe(200);
    const ret = (await db.query.posSales.findFirst({ where: eq(posSales.id, posData(res).returnSaleId) }))!;
    expect(ret.taxSplitKind).toBe('inter_state');
    expect(ret.igstPaise).toBe(ret.taxPaise);
    expect(ret.cgstPaise).toBe(0);
    expect(ret.sgstPaise).toBe(0);
    const [note] = await noteFor(sold.saleId);
    expect(note!.igstReversedPaise).toBe(-ret.igstPaise);
    expect(note!.cgstReversedPaise).toBe(0);
  });
});

describe('refunds add up to what was paid', () => {
  it('three one-unit returns of a 200.00 line refund 200.00 in total, not 201 (and the credit notes agree)', async () => {
    const w = await makePosWorld(app, { pricePaise: 6_667 }); // 3 x 66.67 = 200.01, paid as 200.00
    const sold = await sell(w, { lines: [{ variantId: w.variantId, qty: 3 }] });
    expect(sold.payablePaise).toBe(20_000);
    const refunds: number[] = [];
    for (let i = 0; i < 3; i++) refunds.push((await giveBack(w, sold.saleId, 1).then((r) => (expect(r.res.statusCode, r.res.body).toBe(200), r.refundPaise))));
    expect(refunds.reduce((a, b) => a + b, 0)).toBe(20_000);
    const item = (await getSale(w, sold.saleId)).items[0]!;
    const fourth = await posCall(w, w.owner.token, 'POST', `/sales/${sold.saleId}/returns`, {
      idempotencyKey: idemKey(),
      reason: 'again',
      lines: [{ originalSaleItemId: item.id, qty: 1 }],
      refundTenders: [{ method: 'cash', amountPaise: 6_667 }],
    });
    expect(fourth.statusCode).toBe(409);

    const notes = await noteFor(sold.saleId);
    expect(notes).toHaveLength(3);
    expect(notes.reduce((s, n) => s + n.grandTotalReversedPaise, 0)).toBe(20_000);
    expect(notes.reduce((s, n) => s + n.subtotalReversedPaise + n.taxReversedPaise, 0)).toBe(20_001);
    expect(notes.reduce((s, n) => s + n.roundOffReversedPaise, 0)).toBe(-1);
  });

  it('a refund that is not what the server owes is refused', async () => {
    const w = await makePosWorld(app);
    const sold = await sell(w);
    const item = (await getSale(w, sold.saleId)).items[0]!;
    const res = await posCall(w, w.owner.token, 'POST', `/sales/${sold.saleId}/returns`, {
      idempotencyKey: idemKey(),
      reason: 'size',
      lines: [{ originalSaleItemId: item.id, qty: 1 }],
      refundTenders: [{ method: 'cash', amountPaise: sold.payablePaise + 100 }],
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('a void', () => {
  it('refunds exactly what was paid, credits the invoice in full, and the sale drops out of the month\'s GSTR-1', async () => {
    const w = await makePosWorld(app, { pricePaise: 104_937 });
    const sold = await sell(w);
    const start = new Date(Date.now() - 24 * 3600_000);
    const end = new Date(Date.now() + 24 * 3600_000);
    expect((await loadGstFacts({ scope: { kind: 'seller', storeId: w.storeId }, start, end })).length).toBeGreaterThan(0);

    const voided = await posCall(w, w.owner.token, 'POST', `/sales/${sold.saleId}/void`, { reason: 'wrong bill' });
    expect(voided.statusCode, voided.body).toBe(200);
    const sale = (await db.query.posSales.findFirst({ where: eq(posSales.id, sold.saleId) }))!;
    expect(sale.voidedByAccountId).toBe(w.owner.id);
    const inv = (await db.query.invoices.findFirst({ where: eq(invoices.id, sale.invoiceId!) }))!;
    expect(inv.status).toBe('credited');
    const [note] = await noteFor(sold.saleId);
    expect(note!.grandTotalReversedPaise).toBe(sold.payablePaise);
    expect(await loadGstFacts({ scope: { kind: 'seller', storeId: w.storeId }, start, end })).toHaveLength(0);
  });

  it('two voids at once: one wins and the credit note is issued once', async () => {
    const w = await makePosWorld(app);
    const sold = await sell(w);
    const { fulfilled } = await raceAll(4, () => posCall(w, w.owner.token, 'POST', `/sales/${sold.saleId}/void`, { reason: 'dup' }));
    expect(fulfilled.map((r) => r.statusCode).sort()).toEqual([200, 409, 409, 409]);
    expect(await noteFor(sold.saleId)).toHaveLength(1);
  });
});

describe('a void and the drawer', () => {
  it('a voided cash sale leaves the drawer as it was: counting the float alone closes with no variance', async () => {
    const w = await makePosWorld(app);
    const float = 5_000_00;
    expect((await posCall(w, w.owner.token, 'POST', '/day/open', { openingFloatPaise: float })).statusCode).toBe(200);
    const sold = await sell(w, { lines: [{ variantId: w.variantId, qty: 2 }] });
    expect((await posCall(w, w.owner.token, 'POST', `/sales/${sold.saleId}/void`, { reason: 'wrong bill' })).statusCode).toBe(200);
    const close = await dayClose(w, float);
    expect(close.statusCode, close.body).toBe(200);
    const session = posData(close);
    expect(session.expectedCashPaise).toBe(float);
    expect(session.cashVariancePaise).toBe(0);
  });

  it('a voided card sale is in neither the day\'s takings nor the tender mix', async () => {
    const w = await makePosWorld(app);
    const card = await sell(w, { method: 'card' });
    await posCall(w, w.owner.token, 'POST', `/sales/${card.saleId}/void`, { reason: 'wrong bill' });
    const kept = await sell(w, { method: 'card' });
    const s = posData(await posCall(w, w.owner.token, 'GET', '/summary'));
    expect(s.saleCount).toBe(1);
    expect(s.netSalesPaise).toBe(kept.payablePaise);
    expect(s.byTender.card).toBe(kept.payablePaise);
    expect(s.voidCount).toBe(1);
  });
});

describe('where the refund goes', () => {
  const grantRefund = () =>
    db.insert(subRolePermissionOverrides).values({ scope: 'retailer', subRole: 'staff', action: 'pos.refund', allowed: true }).onConflictDoNothing();

  it('a cashier without manager rights cannot refund a card sale in cash, or more cash than the drawer holds', async () => {
    const w = await makePosWorld(app);
    await grantRefund();
    const card = await sell(w, { method: 'card' });
    const asStaff = await giveBack(w, card.saleId, 1, { token: w.staff.token, method: 'cash' });
    expect(asStaff.res.statusCode).toBe(409);
    expect(posError(asStaff.res).code).toBe('pos_refund_method');
    // The original method is fine; a manager may choose another.
    expect((await giveBack(w, card.saleId, 1, { token: w.staff.token, method: 'card' })).res.statusCode).toBe(200);
  });

  it('refuses a cash refund the drawer cannot cover, unless a manager makes it', async () => {
    const w = await makePosWorld(app);
    await grantRefund();
    const upi = await sell(w, { method: 'upi' }); // no cash came in
    const short = await giveBack(w, upi.saleId, 1, { token: w.staff.token, method: 'cash' });
    // Method cap comes first for a UPI sale; the drawer rule is exercised on a cash-paid sale below.
    expect(short.res.statusCode).toBe(409);

    const cash = await sell(w, { method: 'cash' });
    // Take the cash out of the drawer by refunding a different sale in cash as a manager, then try as staff.
    const drained = await giveBack(w, upi.saleId, 1, { token: w.manager.token, method: 'cash' });
    expect(drained.res.statusCode, drained.res.body).toBe(200); // manager override: the drawer goes short
    const empty = await giveBack(w, cash.saleId, 1, { token: w.staff.token, method: 'cash' });
    expect(empty.res.statusCode).toBe(409);
    expect(posError(empty.res).code).toBe('pos_drawer_short');
  });
});

describe('an exchange', () => {
  it('against an inter-state B2B sale nets in IGST and the invoice for the new item carries the round-off', async () => {
    const w = await makePosWorld(app);
    const dearer = await addVariant(w, 104_937);
    const sold = await sell(w, { customer: { name: 'Shop', gstin: validGstin('29'), address: '12 MG Road' } });
    const item = (await getSale(w, sold.saleId)).items[0]!;
    const q = posData(await posCall(w, w.owner.token, 'POST', `/sales/${sold.saleId}/returns/quote`, { lines: [{ originalSaleItemId: item.id, qty: 1 }] }));
    const newPayable = posData(await posCall(w, w.owner.token, 'POST', '/quote', { lines: [{ variantId: dearer.variantId, qty: 1 }] })).payablePaise as number;
    const res = await posCall(w, w.owner.token, 'POST', `/sales/${sold.saleId}/exchange`, {
      idempotencyKey: idemKey(),
      reason: 'upgrade',
      returnLines: [{ originalSaleItemId: item.id, qty: 1 }],
      newLines: [{ variantId: dearer.variantId, qty: 1 }],
      collectTenders: [{ method: 'cash', amountPaise: newPayable - q.refundPaise, tenderedPaise: newPayable - q.refundPaise }],
    });
    expect(res.statusCode, res.body).toBe(200);
    const row = (await db.query.posSales.findFirst({ where: eq(posSales.id, posData(res).exchangeSaleId) }))!;
    expect(row.taxSplitKind).toBe('inter_state');
    expect(row.cgstPaise).toBe(0);
    expect(row.igstPaise).toBe(row.taxPaise);
    expect(row.payablePaise).toBe(newPayable - q.refundPaise);
    const inv = (await db.query.invoices.findFirst({ where: eq(invoices.posSaleId, row.id) }))!;
    expect(inv.grandTotalPaise).toBe(newPayable);
  });
});
