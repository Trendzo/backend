/**
 * Document numbering (audit ENG-4, ENG-5, INV-M2, INV-M6): one fixed format {SERIES}/{FY4}/{SEQ6},
 * one counter per (legal entity, Indian financial year, series), gap-free, dated by the event.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { invoices, orders } from '@/db/schema/index.js';
import { newId } from '@/shared/ids.js';
import {
  DocumentSeries,
  fiscalYearCode,
  formatDocumentNumber,
  istFiscalYear,
  nextDocumentNumber,
} from '@/shared/invoicing/numbering.js';
import { memoryObjects } from '@/shared/storage/drivers/memory.driver.js';
import { createMoneyWorld, driveToDelivered, drainJobs, placeOrder, retireOutboxBacklog } from './helpers/money-kit.js';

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

const entity = () => newId('le');
const NUMBER_FORMAT = /^[A-Z]{3}\/\d{4}\/\d{6}$/;

describe('the format (pure)', () => {
  it('is {SERIES}/{FY4}/{SEQ6}: 15 characters, inside the 16-character GST limit', () => {
    const n = formatDocumentNumber(DocumentSeries.taxInvoice, '2026-27', 123);
    expect(n).toBe('INV/2627/000123');
    expect(n.length).toBeLessThanOrEqual(16);
    expect(fiscalYearCode('2099-00')).toBe('9900');
  });

  it('refuses a sequence the six digits cannot hold, or a malformed year', () => {
    expect(() => formatDocumentNumber('INV', '2026-27', 0)).toThrow();
    expect(() => formatDocumentNumber('INV', '2026-27', 1_000_000)).toThrow();
    expect(() => fiscalYearCode('2026')).toThrow();
  });

  it('cuts the financial year on the Indian calendar, not UTC', () => {
    expect(istFiscalYear(new Date('2027-03-31T18:29:59Z'))).toBe('2026-27'); // 23:59:59 IST, 31 Mar
    expect(istFiscalYear(new Date('2027-03-31T18:30:00Z'))).toBe('2027-28'); // 00:00:00 IST, 1 Apr
    expect(istFiscalYear(new Date('2026-12-21T00:00:00Z'))).toBe('2026-27');
    expect(istFiscalYear(new Date('2026-04-01T00:00:00+05:30'))).toBe('2026-27');
  });
});

describe('the counter', () => {
  it('hands 20 concurrent issuers 20 distinct, consecutive numbers', async () => {
    const legalEntityId = entity();
    const issuedAt = new Date('2026-12-21T10:00:00Z');
    const got = await Promise.all(
      Array.from({ length: 20 }, () =>
        db.transaction((tx) => nextDocumentNumber(tx, { legalEntityId, series: 'INV', issuedAt })),
      ),
    );
    const seqs = got.map((g) => g.sequenceNo).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(new Set(got.map((g) => g.number)).size).toBe(20);
  });

  it('gives the number back when the issuing transaction rolls back (no gaps)', async () => {
    const legalEntityId = entity();
    const issuedAt = new Date('2026-12-21T10:00:00Z');
    await expect(
      db.transaction(async (tx) => {
        await nextDocumentNumber(tx, { legalEntityId, series: 'INV', issuedAt });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    const next = await db.transaction((tx) => nextDocumentNumber(tx, { legalEntityId, series: 'INV', issuedAt }));
    expect(next.number).toBe('INV/2627/000001');
  });

  it('keeps a separate counter per series, per entity and per financial year', async () => {
    const a = entity();
    const b = entity();
    const take = (legalEntityId: string, series: 'INV' | 'CRN', iso: string) =>
      db.transaction((tx) => nextDocumentNumber(tx, { legalEntityId, series, issuedAt: new Date(iso) }));
    expect((await take(a, 'INV', '2026-12-21T10:00:00Z')).number).toBe('INV/2627/000001');
    expect((await take(a, 'INV', '2026-12-22T10:00:00Z')).number).toBe('INV/2627/000002');
    expect((await take(a, 'CRN', '2026-12-22T10:00:00Z')).number).toBe('CRN/2627/000001');
    expect((await take(b, 'INV', '2026-12-22T10:00:00Z')).number).toBe('INV/2627/000001');
    // 00:00 IST on 1 April restarts the count under the new year's code.
    expect((await take(a, 'INV', '2027-03-31T18:30:00Z')).number).toBe('INV/2728/000001');
    expect((await take(a, 'INV', '2027-03-31T18:29:00Z')).number).toBe('INV/2627/000003');
  });
});

describe('a delivered order', () => {
  it('is invoiced under the new format, dated by delivery, with a private PDF', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    await driveToDelivered(world, orderId);
    const invoice = await db.query.invoices.findFirst({ where: and(eq(invoices.orderId, orderId), eq(invoices.kind, 'tax_invoice')) });
    const order = await db.query.orders.findFirst({ where: eq(orders.id, orderId) });
    expect(invoice).toBeTruthy();
    expect(invoice!.invoiceNumber).toMatch(NUMBER_FORMAT);
    expect(invoice!.invoiceNumber).toBe('INV/' + fiscalYearCode(istFiscalYear(order!.deliveredAt!)) + '/000001');
    expect(invoice!.calcVersion).toBe(2);
    expect(invoice!.issuedAt!.getTime()).toBe(order!.deliveredAt!.getTime());
    // The stored PDF can never collide with another seller's document that has the same number.
    const other = await createMoneyWorld(app);
    const o2 = await placeOrder(other, {});
    await driveToDelivered(other, o2.orderId);
    const second = await db.query.invoices.findFirst({ where: and(eq(invoices.orderId, o2.orderId), eq(invoices.kind, 'tax_invoice')) });
    expect(second!.invoiceNumber).toBe(invoice!.invoiceNumber);
    expect(second!.legalEntityId).not.toBe(invoice!.legalEntityId);
    await expect.poll(async () => (await db.query.invoices.findFirst({ where: eq(invoices.id, invoice!.id) }))?.pdfKey).toBeTruthy();
    const fresh = await db.query.invoices.findFirst({ where: eq(invoices.id, invoice!.id) });
    expect(fresh!.pdfKey).toBe(`documents/${fresh!.legalEntityId}/${fresh!.id}.pdf`);
    expect(fresh!.pdfUrl).toBeNull();
    expect(memoryObjects.has(fresh!.pdfKey!)).toBe(true);
  });

  it('is filed under the year the goods were delivered, even when the job runs after midnight on 1 April', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    await driveToDelivered(world, orderId, { drain: false });
    // Delivered at 23:59 IST on 31 March; the outbox only gets to the job well into the new year.
    const deliveredAt = new Date('2027-03-31T18:29:00Z');
    await db.update(orders).set({ deliveredAt }).where(eq(orders.id, orderId));
    await drainJobs();
    const invoice = await db.query.invoices.findFirst({ where: and(eq(invoices.orderId, orderId), eq(invoices.kind, 'tax_invoice')) });
    expect(invoice!.fiscalYear).toBe('2026-27');
    expect(invoice!.invoiceNumber).toBe('INV/2627/000001');
    expect(invoice!.issuedAt!.toISOString()).toBe(deliveredAt.toISOString());
  });
});

describe('the database refuses what the code must never write', () => {
  async function template() {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    await driveToDelivered(world, orderId);
    return (await db.query.invoices.findFirst({ where: and(eq(invoices.orderId, orderId), eq(invoices.kind, 'tax_invoice')) }))!;
  }
  const clone = (base: typeof invoices.$inferSelect, over: Partial<typeof invoices.$inferInsert>) => ({
    ...base,
    id: newId('inv'),
    sequenceNo: base.sequenceNo + 100,
    ...over,
  });

  it('a new-style document with an off-format number', async () => {
    const base = await template();
    await expect(
      db.insert(invoices).values(clone(base, { invoiceNumber: 'INV-2026-27-00500', orderId: null, posSaleId: newId('ps') })),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('the same number twice for one seller', async () => {
    const base = await template();
    await expect(
      db.insert(invoices).values(clone(base, { orderId: null, posSaleId: newId('ps') })),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('a second tax invoice for one order', async () => {
    const base = await template();
    await expect(
      db.insert(invoices).values(clone(base, { invoiceNumber: 'INV/2627/000777' })),
    ).rejects.toMatchObject({ code: '23505' });
  });
});
