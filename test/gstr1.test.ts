/**
 * GSTR-1: built from the lines of the issued documents, one seller and one Indian month at a time. An invoice
 * adds, a credit note subtracts, online orders are in the outward tables AND summarised for Table 14, and a month that cannot be proven complete
 * is refused rather than under-reported.
 */
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensureInvoiceLines } from '@/shared/invoicing/ensure-lines.js';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { gstReturnFiles, invoiceLines, invoices, orderItems, refundDisbursements, refundLines, refunds } from '@/db/schema/index.js';
import { newId } from '@/shared/ids.js';
import { buildGstr1Json } from '@/shared/gst-portal/gstr1-json.js';
import { b2clThresholdPaise, buildGstr1, csvText, gstr1ToCsv, type GstFact } from '@/shared/invoicing/gstr1.js';
import { computeTcs, readTcsRateBp } from '@/shared/money/tcs.js';
import { generateTcsReconciliationCsv } from '@/shared/settlement/tcs-csv.js';
import { issueCreditNoteForRefund } from '@/shared/invoicing/issuance.js';
import { istFiscalYear, istMonthRange, parseReturnPeriod } from '@/shared/time/ist.js';
import { memoryObjects } from '@/shared/storage/drivers/memory.driver.js';
import { bearer, makeAccount, makeStore, makeVariant } from './helpers/retailer-fixtures.js';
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

const fact = (o: Partial<GstFact> = {}): GstFact => ({
  doc: 'invoice', channel: 'counter', series: 'POS', sequenceNo: 1, documentNumber: 'POS/2627/000001', parentNumber: null,
  documentDate: new Date('2026-12-05T06:00:00Z'), buyerGstin: null, placeOfSupply: '27', taxSplitKind: 'intra_state',
  hsn: '6109', uqc: 'PCS', rateBp: 500, documentValuePaise: 105_000, invoiceValuePaise: 105_000, invoiceDate: new Date('2026-12-05T06:00:00Z'),
  qty: 1, taxablePaise: 100_000, cgstPaise: 2_500, sgstPaise: 2_500, igstPaise: 0, ...o,
});
const credit = (o: Partial<GstFact> = {}) =>
  fact({ doc: 'credit_note', series: 'PCN', documentNumber: 'PCN/2627/000001', parentNumber: 'POS/2627/000001', qty: -1, taxablePaise: -100_000, cgstPaise: -2_500, sgstPaise: -2_500, ...o });

describe('the return, from lines', () => {
  it('puts a registered buyer in B2B, one row per invoice and rate, with the place of supply the invoice recorded', () => {
    const inter = { buyerGstin: '29AAACC1206D1ZM', placeOfSupply: '29', taxSplitKind: 'inter_state' as const, cgstPaise: 0, sgstPaise: 0, igstPaise: 5_000 };
    const r = buildGstr1([fact(inter), fact({ ...inter, rateBp: 1200, igstPaise: 12_000 })], { ecoGstin: null });
    expect(r.b2b).toHaveLength(2);
    expect(r.b2b[0]).toMatchObject({ gstin: '29AAACC1206D1ZM', placeOfSupply: '29', invoiceDate: '2026-12-05', igstPaise: 5_000, cgstPaise: 0 });
    expect(r.b2cs).toHaveLength(0);
  });

  it('files a registered buyer from another state, charged CGST+SGST, under the seller\'s own state: the tax heads decide it', () => {
    const r = buildGstr1([fact({ buyerGstin: '29AAACC1206D1ZM' })], { ecoGstin: null });
    expect(r.b2b[0]).toMatchObject({ placeOfSupply: '27', cgstPaise: 2_500, sgstPaise: 2_500, igstPaise: 0 });
  });

  it('nets a credit note against the same place of supply and rate for unregistered buyers', () => {
    const r = buildGstr1([fact(), fact({ documentNumber: 'POS/2627/000002', sequenceNo: 2, taxablePaise: 50_000, cgstPaise: 1_250, sgstPaise: 1_250 }), credit()], { ecoGstin: null });
    expect(r.b2cs).toHaveLength(1);
    expect(r.b2cs[0]).toMatchObject({ placeOfSupply: '27', rateBp: 500, taxablePaise: 50_000, cgstPaise: 1_250, sgstPaise: 1_250 });
  });

  it('keeps inter-state counter sales apart from intra-state ones', () => {
    const r = buildGstr1([fact(), fact({ taxSplitKind: 'inter_state', placeOfSupply: '29', cgstPaise: 0, sgstPaise: 0, igstPaise: 5_000 })], { ecoGstin: null });
    expect(r.b2cs.map((x) => x.placeOfSupply).sort()).toEqual(['27', '29']);
  });

  it('reports a credit note to a registered buyer under its invoice', () => {
    const r = buildGstr1([fact({ buyerGstin: '29AAACC1206D1ZM' }), credit({ buyerGstin: '29AAACC1206D1ZM' })], { ecoGstin: null });
    expect(r.cdnr).toHaveLength(1);
    expect(r.cdnr[0]).toMatchObject({ noteNumber: 'PCN/2627/000001', invoiceNumber: 'POS/2627/000001', taxablePaise: 100_000 });
  });

  it('lists online sales in the outward tables with ClosetX as operator, and summarises them for Table 14', () => {
    const online = (n: number, o: Partial<GstFact> = {}) => fact({ channel: 'online', series: 'INV', documentNumber: `INV/2627/00000${n}`, sequenceNo: n, ...o });
    const r = buildGstr1([online(1), online(2), credit({ channel: 'online', series: 'CRN', documentNumber: 'CRN/2627/000001', parentNumber: 'INV/2627/000001' })], { ecoGstin: '27AAACC1206D1ZM' });
    expect(r.marketplace).toMatchObject({ ecoGstin: '27AAACC1206D1ZM', taxablePaise: 100_000, cgstPaise: 2_500, sgstPaise: 2_500 });
    expect(r.b2b).toHaveLength(0);
    expect(r.b2cs).toHaveLength(1);
    expect(r.b2cs[0]).toMatchObject({ etin: '27AAACC1206D1ZM', taxablePaise: 100_000 });
    expect(buildGstr1([fact()], { ecoGstin: null }).marketplace).toBeNull();
  });

  it('summarises HSN net of returns and lists documents as first, last and count per series', () => {
    const r = buildGstr1([fact(), fact({ documentNumber: 'POS/2627/000003', sequenceNo: 3, qty: 2 }), credit()], {
      ecoGstin: null,
      cancelled: [{ doc: 'invoice', series: 'POS', sequenceNo: 4, documentNumber: 'POS/2627/000004' }],
    });
    expect(r.hsnB2b).toHaveLength(0);
    expect(r.hsnB2c).toHaveLength(1);
    expect(r.hsnB2c[0]).toMatchObject({ hsn: '6109', uqc: 'PCS', rateBp: 500, qty: 2, taxablePaise: 100_000 });
    expect(r.docs.find((d) => d.series === 'POS')).toMatchObject({ from: 'POS/2627/000001', to: 'POS/2627/000004', count: 3, cancelled: 1 });
    expect(r.docs.find((d) => d.series === 'PCN')).toMatchObject({ count: 1 });
  });
});

describe('B2C large', () => {
  const inter = { taxSplitKind: 'inter_state' as const, placeOfSupply: '29', cgstPaise: 0, sgstPaise: 0, igstPaise: 5_000 };

  it('lists an inter-state unregistered invoice above ₹1 lakh one by one, and sums one of exactly ₹1 lakh', () => {
    const r = buildGstr1(
      [
        fact({ ...inter, invoiceValuePaise: 10_000_000 }),
        fact({ ...inter, documentNumber: 'POS/2627/000002', sequenceNo: 2, invoiceValuePaise: 10_000_001 }),
      ],
      { ecoGstin: null },
    );
    expect(r.b2cl).toHaveLength(1);
    expect(r.b2cl[0]).toMatchObject({ invoiceNumber: 'POS/2627/000002', placeOfSupply: '29' });
    expect(r.b2cs).toHaveLength(1);
  });

  it('reports a credit note against a large invoice on its own, not netted into the small-sales line', () => {
    const big = { ...inter, invoiceValuePaise: 20_000_000 };
    const r = buildGstr1([fact(big), credit({ ...big, taxablePaise: -100_000, cgstPaise: 0, sgstPaise: 0, igstPaise: -5_000 })], { ecoGstin: null });
    expect(r.cdnur).toHaveLength(1);
    expect(r.cdnur[0]).toMatchObject({ noteNumber: 'PCN/2627/000001', taxablePaise: 100_000 });
    expect(r.b2cs).toHaveLength(0);
  });

  it('used ₹2.5 lakh before August 2024', () => {
    expect(b2clThresholdPaise(new Date('2024-07-31T18:29:59Z'))).toBe(25_000_000);
    expect(b2clThresholdPaise(new Date('2024-07-31T18:30:00Z'))).toBe(10_000_000);
  });
});

describe('return periods', () => {
  it('reads a month or a financial-year quarter', () => {
    expect(parseReturnPeriod('2026-12')).toMatchObject({ fp: '122026', filingType: 'M' });
    const q4 = parseReturnPeriod('2026-Q4');
    expect(q4).toMatchObject({ fp: '032027', filingType: 'Q' });
    expect(q4.start.toISOString()).toBe('2026-12-31T18:30:00.000Z');
    expect(q4.end.toISOString()).toBe('2027-03-31T18:30:00.000Z');
    expect(parseReturnPeriod('2026-Q1').start.toISOString()).toBe('2026-03-31T18:30:00.000Z');
    expect(() => parseReturnPeriod('2026-Q5')).toThrow();
  });
});

describe('the portal JSON', () => {
  const build = (facts: GstFact[]) =>
    buildGstr1Json({ gstin: '27AAFCK1234M1Z5', period: parseReturnPeriod('2026-12'), gstr1: buildGstr1(facts, { ecoGstin: '27AAACC1206D1ZM' }) });

  it('states amounts in rupees, groups B2B by buyer and invoice, and reports the operator for online sales', () => {
    const gstin = '29AAACC1206D1ZM';
    const json = build([
      fact({ buyerGstin: gstin }),
      fact({ buyerGstin: gstin, rateBp: 1200, taxablePaise: 50_000, cgstPaise: 3_000, sgstPaise: 3_000 }),
      fact({ channel: 'online', series: 'INV', documentNumber: 'INV/2627/000001' }),
    ]);
    expect(json).toMatchObject({ gstin: '27AAFCK1234M1Z5', fp: '122026', filing_typ: 'M' });
    expect(json.b2b).toHaveLength(1);
    expect(json.b2b![0]!.inv).toHaveLength(1);
    expect(json.b2b![0]!.inv[0]).toMatchObject({ inum: 'POS/2627/000001', idt: '05-12-2026', val: 1050, pos: '27' });
    expect(json.b2b![0]!.inv[0]!.itms.map((i) => i.itm_det.rt)).toEqual([5, 12]);
    expect(json.b2cs).toEqual([expect.objectContaining({ typ: 'E', etin: '27AAACC1206D1ZM', sply_ty: 'INTRA', txval: 1000 })]);
    expect(json.supeco!.clttx[0]).toMatchObject({ etin: '27AAACC1206D1ZM', suppval: 1000 });
    expect(json.doc_issue.doc_det[0]).toMatchObject({ doc_num: 1 });
  });

  it('keeps a nil return valid and refuses items without an HSN code', () => {
    expect(build([]).doc_issue.doc_det).toEqual([]);
    expect(() => build([fact({ hsn: '(unclassified)' })])).toThrow(/HSN/);
  });
});

describe('the CSV', () => {
  it('neutralises spreadsheet formulas in text, quotes separators, and keeps negative amounts as numbers', () => {
    expect(csvText('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvText('+91')).toBe("'+91");
    expect(csvText('-1')).toBe("'-1");
    expect(csvText('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvText('a,b')).toBe('"a,b"');
    expect(csvText(null)).toBe('');
    const gstin = '29AAACC1206D1ZM';
    const csv = gstr1ToCsv('2026-12', buildGstr1([fact({ buyerGstin: gstin }), credit()], { ecoGstin: null }));
    expect(csv).toContain(',-1000.00,'); // a net-negative line stays a number: amounts never go through csvText
    expect(csv).not.toContain("'-");
    expect(csv.startsWith('GSTR-1,2026-12')).toBe(true);
  });
});

describe('Indian months and years', () => {
  it('a month starts at midnight IST, which is the evening before in UTC', () => {
    const { start, end } = istMonthRange('2026-04');
    expect(start.toISOString()).toBe('2026-03-31T18:30:00.000Z');
    expect(end.toISOString()).toBe('2026-04-30T18:30:00.000Z');
    expect(() => istMonthRange('2026-13')).toThrow();
    expect(istFiscalYear(new Date('2027-03-31T18:29:59Z'))).toBe('2026-27');
    expect(istFiscalYear(new Date('2027-03-31T18:30:00Z'))).toBe('2027-28');
  });
});

const currentPeriod = () => {
  const ist = new Date(Date.now() + 5.5 * 3_600_000);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}`;
};
const getReturn = (token: string, path: string) => app.inject({ method: 'GET', url: `/api/v1/retailer/reports/gst/${path}`, headers: auth(token) });

describe('a seller\'s return from real orders', () => {
  it('shows the delivered order as the marketplace line, then nets it to zero when the item is credited', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, { qty: 2 });
    await driveToDelivered(world, orderId);
    const invoice = (await db.query.invoices.findFirst({ where: and(eq(invoices.orderId, orderId), eq(invoices.kind, 'tax_invoice')) }))!;
    const period = currentPeriod();

    const before = data(await getReturn(world.retailerToken, `gstr1?period=${period}`));
    expect(before.marketplace.taxablePaise).toBe(invoice.taxableValuePaise);
    expect(before.marketplace.cgstPaise + before.marketplace.sgstPaise + before.marketplace.igstPaise).toBe(invoice.cgstPaise + invoice.sgstPaise + invoice.igstPaise);
    expect(before.b2b).toHaveLength(0);
    expect(before.b2cs.reduce((s: number, x: { taxablePaise: number }) => s + x.taxablePaise, 0)).toBe(invoice.taxableValuePaise);
    expect(before.docs.find((d: { series: string }) => d.series === 'INV').count).toBe(1);

    const summary = data(await getReturn(world.retailerToken, `summary?period=${period}`));
    expect(summary.totals.taxableValuePaise).toBe(invoice.taxableValuePaise);
    expect(summary.supplyType.b2c.saleCount).toBe(1);

    const [item] = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId)).limit(1);
    const refundId = newId('rfd');
    await db.insert(refunds).values({ id: refundId, orderId, totalRefundPaise: item!.lineSubtotalPaise, reason: 't' });
    await db.insert(refundLines).values({ id: newId('rfl'), refundId, orderItemId: item!.id, refundedAmountPaise: item!.lineSubtotalPaise });
    await db.insert(refundDisbursements).values({ id: newId('rfdd'), refundId, destination: 'wallet', amountPaise: item!.lineSubtotalPaise, status: 'succeeded', settledAt: new Date() });
    await issueCreditNoteForRefund({ refundId, reason: 'Return' });

    const after = data(await getReturn(world.retailerToken, `gstr1?period=${period}`));
    expect(after.marketplace.taxablePaise).toBe(0);
    expect([...after.hsnB2b, ...after.hsnB2c].reduce((s: number, h: { qty: number }) => s + h.qty, 0)).toBe(0);
    const hsn = data(await getReturn(world.retailerToken, `hsn-summary?period=${period}`));
    expect(hsn.rows.reduce((s: number, h: { taxableValuePaise: number }) => s + h.taxableValuePaise, 0)).toBe(0);
    expect(data(await getReturn(world.retailerToken, `summary?period=${period}`)).creditNotes.count).toBe(1);
  });

  it('shows a seller nothing of another seller, and refuses a malformed period', async () => {
    const mine = await createMoneyWorld(app);
    const { orderId } = await placeOrder(mine, {});
    await driveToDelivered(mine, orderId);
    const other = await createMoneyWorld(app);
    expect(data(await getReturn(other.retailerToken, `gstr1?period=${currentPeriod()}`)).marketplace).toBeNull();
    expect((await getReturn(mine.retailerToken, 'gstr1?period=2026-13')).statusCode).toBe(422);
    expect((await getReturn(mine.retailerToken, 'gstr1')).statusCode).toBe(422);
  });

  it('serves the CSV as a download', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    await driveToDelivered(world, orderId);
    const res = await getReturn(world.retailerToken, `gstr1.csv?period=${currentPeriod()}`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain(`gstr1-${currentPeriod()}.csv`);
    expect(res.body).toContain('Supplies through an e-commerce operator');
  });

  it('refuses a month whose documents have no lines, instead of under-reporting it', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    await driveToDelivered(world, orderId);
    const invoice = (await db.query.invoices.findFirst({ where: and(eq(invoices.orderId, orderId), eq(invoices.kind, 'tax_invoice')) }))!;
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.delete(invoiceLines).where(eq(invoiceLines.invoiceId, invoice.id));
    });
    const res = await getReturn(world.retailerToken, `gstr1?period=${currentPeriod()}`);
    expect(res.statusCode, res.body).toBe(409);
    // Put the lines back: other tests read every seller's documents.
    await db.transaction((tx) => ensureInvoiceLines(tx, invoice));
  });
});

describe('a counter sale to a registered buyer in another state', () => {
  it('is filed B2B under the buyer\'s state with IGST', async () => {
    const storeId = await makeStore({ posBillingEnabled: true });
    const token = (await makeAccount(storeId, 'owner')).token;
    const { variantId } = await makeVariant(storeId, { stock: 10, pricePaise: 100_000, name: 'Shirt' });
    const buyerGstin = validGstin('29');
    const customer = { name: 'Buyer Traders', gstin: buyerGstin, address: '12 MG Road, Bengaluru' };
    const quote = await app.inject({ method: 'POST', url: '/api/v1/retailer/pos/quote', headers: bearer(token), payload: { lines: [{ variantId, qty: 1 }], customer } });
    const payable = JSON.parse(quote.body).data.payablePaise as number;
    const sale = await app.inject({
      method: 'POST', url: '/api/v1/retailer/pos/sales', headers: bearer(token),
      payload: { idempotencyKey: newId('idem'), lines: [{ variantId, qty: 1 }], customer, tenders: [{ method: 'cash', amountPaise: payable, tenderedPaise: payable }] },
    });
    expect(sale.statusCode, sale.body).toBe(200);
    const r = data(await getReturn(token, `gstr1?period=${currentPeriod()}`));
    expect(r.b2b).toHaveLength(1);
    expect(r.b2b[0]).toMatchObject({ gstin: buyerGstin, placeOfSupply: '29', cgstPaise: 0, sgstPaise: 0 });
    expect(r.b2b[0].igstPaise).toBeGreaterThan(0);
    expect(r.b2cs).toHaveLength(0);
  });
});

describe('a counter sale', () => {
  it('is in B2CS, and its return takes it back out', async () => {
    const storeId = await makeStore({ posBillingEnabled: true });
    const token = (await makeAccount(storeId, 'owner')).token;
    const { variantId } = await makeVariant(storeId, { stock: 10, pricePaise: 100_000, name: 'Shirt' });
    const quote = await app.inject({ method: 'POST', url: '/api/v1/retailer/pos/quote', headers: bearer(token), payload: { lines: [{ variantId, qty: 1 }] } });
    const payable = JSON.parse(quote.body).data.payablePaise as number;
    const sale = await app.inject({
      method: 'POST', url: '/api/v1/retailer/pos/sales', headers: bearer(token),
      payload: { idempotencyKey: newId('idem'), lines: [{ variantId, qty: 1 }], tenders: [{ method: 'cash', amountPaise: payable, tenderedPaise: payable }] },
    });
    expect(sale.statusCode, sale.body).toBe(200);
    const saleId = JSON.parse(sale.body).data.saleId as string;
    const period = currentPeriod();

    const sold = data(await getReturn(token, `gstr1?period=${period}`));
    expect(sold.marketplace).toBeNull();
    expect(sold.b2cs.length).toBeGreaterThan(0);
    expect(sold.b2cs.reduce((s: number, x: { taxablePaise: number }) => s + x.taxablePaise, 0)).toBeGreaterThan(0);

    const got = await app.inject({ method: 'GET', url: `/api/v1/retailer/pos/sales/${saleId}`, headers: bearer(token) });
    const item = JSON.parse(got.body).data.items[0] as { id: string; netLinePaise: number };
    const ret = await app.inject({
      method: 'POST', url: `/api/v1/retailer/pos/sales/${saleId}/returns`, headers: bearer(token),
      payload: { idempotencyKey: newId('idem'), reason: 'r', lines: [{ originalSaleItemId: item.id, qty: 1 }], refundTenders: [{ method: 'cash', amountPaise: item.netLinePaise }] },
    });
    expect(ret.statusCode, ret.body).toBe(200);
    const net = data(await getReturn(token, `gstr1?period=${period}`));
    expect(net.b2cs.reduce((s: number, x: { taxablePaise: number }) => s + x.taxablePaise, 0)).toBe(0);
    expect(net.docs.map((d: { series: string }) => d.series).sort()).toEqual(['PCN', 'POS']);
  });
});

describe('the TCS export', () => {
  it('is the tax collected at source on each seller\'s online supplies, net of returns, the same lines as their GSTR-1', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, { qty: 2 });
    await driveToDelivered(world, orderId);
    const [item] = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId)).limit(1);
    const refundId = newId('rfd');
    await db.insert(refunds).values({ id: refundId, orderId, totalRefundPaise: 1, reason: 't' });
    await db.insert(refundLines).values({ id: newId('rfl'), refundId, orderItemId: item!.id, refundedAmountPaise: 1 });
    await issueCreditNoteForRefund({ refundId, reason: 'Return' });

    const period = currentPeriod();
    const { buffer } = await generateTcsReconciliationCsv({ period });
    const rows = buffer.toString('utf8').trim().split('\r\n').slice(1).map((l) => l.split(','));
    const gstin = '27AAFCK1234M1Z5'; // every money-kit seller shares it, so the row is the sum over them
    const mine = rows.find((r) => r[0] === gstin)!;
    expect(mine).toBeTruthy();

    const { start, end } = istMonthRange(period);
    const sum = async (q: string) => Number((await db.execute(sql.raw(q))).rows[0]!.v);
    const win = `>= '${start.toISOString()}' AND `;
    const gross = await sum(`SELECT coalesce(sum(l.taxable_value_paise),0) v FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id WHERE i.status='issued' AND i.kind IN ('tax_invoice','supplementary_invoice') AND i.order_id IS NOT NULL AND i.store_gstin_snap='${gstin}' AND i.issued_at ${win} i.issued_at < '${end.toISOString()}'`);
    const returned = await sum(`SELECT coalesce(sum(l.taxable_value_paise),0) v FROM credit_note_lines l JOIN credit_notes c ON c.id = l.credit_note_id JOIN invoices i ON i.id = c.parent_invoice_id WHERE i.status='issued' AND i.kind IN ('tax_invoice','supplementary_invoice') AND i.order_id IS NOT NULL AND i.store_gstin_snap='${gstin}' AND c.issued_at ${win.replace('i.issued_at','c.issued_at')} c.issued_at < '${end.toISOString()}'`);
    expect(returned).toBeGreaterThan(0);
    expect(Math.round(Number(mine[2]) * 100)).toBe(gross);
    expect(Math.round(Number(mine[3]) * 100)).toBe(returned);
    const net = gross - returned;
    expect(Math.round(Number(mine[4]) * 100)).toBe(net);
    expect(Math.round(Number(mine[5]) * 100)).toBe(computeTcs(net, await readTcsRateBp(db)));
  });
});

describe('ClosetX\'s own return files', () => {
  const generate = (world: Awaited<ReturnType<typeof createMoneyWorld>>, kind: string, period: string) =>
    app.inject({ method: 'POST', url: '/api/v1/admin/gst-returns/generate', headers: auth(world.adminToken), payload: { kind, period } });

  it('keeps one private file per return per month, replaced when generated again', async () => {
    const world = await createMoneyWorld(app);
    const period = '2031-01';
    const first = await generate(world, 'gstr1', period);
    expect(first.statusCode, first.body).toBe(200);
    expect(data(first).status).toBe('ready');
    const again = await generate(world, 'gstr1', period);
    expect(again.statusCode, again.body).toBe(200);
    const rows = await db.select().from(gstReturnFiles).where(and(eq(gstReturnFiles.period, period), eq(gstReturnFiles.kind, 'gstr1')));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.fileKey).toBeTruthy();
    expect(memoryObjects.get(rows[0]!.fileKey!)!.body.toString('utf8')).toContain(`GSTR-1,${period}`);

    const list = await app.inject({ method: 'GET', url: '/api/v1/admin/gst-returns', headers: auth(world.adminToken) });
    const mine = (data(list) as { period: string; kind: string; downloadUrl: string | null }[]).find((f) => f.period === period && f.kind === 'gstr1');
    expect(mine?.downloadUrl).toBeTruthy();
  });

  it('generates the TCS file too, and has no GSTR-3B', async () => {
    const world = await createMoneyWorld(app);
    expect((await generate(world, 'tcs_reconciliation', '2031-02')).statusCode).toBe(200);
    expect((await generate(world, 'gstr3b', '2031-02')).statusCode).toBe(422);
  });

  it('a return cannot be "ready" without a file', async () => {
    const id = newId('gstr');
    await expect(db.insert(gstReturnFiles).values({ id, period: '2031-03', kind: 'gstr1', status: 'ready' })).rejects.toThrow();
  });
});
