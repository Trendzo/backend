/**
 * Credit notes are built from the invoice lines they reverse: the figures are the line's own, pro rata for
 * a part quantity, the last unit takes the remainder, and the database refuses to credit a line twice over.
 */
import { and, asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import {
  creditNoteLines,
  creditNotes,
  invoiceLines,
  invoices,
  orderItems,
  refundDisbursements,
  refundLines,
  refunds,
} from '@/db/schema/index.js';
import { insertCreditNote } from '@/shared/invoicing/credit-note.js';
import { issueCreditNoteForRefund } from '@/shared/invoicing/issuance.js';
import { newId } from '@/shared/ids.js';
import { memoryObjects } from '@/shared/storage/drivers/memory.driver.js';
import { bearer, makeAccount, makeStore, makeVariant } from './helpers/retailer-fixtures.js';
import { createMoneyWorld, drainJobs, driveToDelivered, placeOrder, raceAll, retireOutboxBacklog } from './helpers/money-kit.js';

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

async function refundWholeItem(orderId: string, opts: { goodwill?: boolean } = {}) {
  const [item] = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId)).limit(1);
  const refundId = newId('rfd');
  await db.insert(refunds).values({ id: refundId, orderId, totalRefundPaise: item!.lineSubtotalPaise, reason: 'test' });
  if (!opts.goodwill) {
    await db.insert(refundLines).values({
      id: newId('rfl'), refundId, orderItemId: item!.id, refundedAmountPaise: item!.lineSubtotalPaise,
    });
  }
  await db.insert(refundDisbursements).values({
    id: newId('rfdd'), refundId, destination: 'wallet', amountPaise: item!.lineSubtotalPaise, status: 'succeeded', settledAt: new Date(),
  });
  return refundId;
}

async function deliveredInvoice() {
  const world = await createMoneyWorld(app);
  const { orderId } = await placeOrder(world, { qty: 3 });
  await driveToDelivered(world, orderId);
  const invoice = (await db.query.invoices.findFirst({ where: and(eq(invoices.orderId, orderId), eq(invoices.kind, 'tax_invoice')) }))!;
  return { world, orderId, invoice };
}

describe('an online refund', () => {
  it('reverses the invoice line in full, on the refund date, in the CRN series, and renders from the outbox', async () => {
    const { orderId, invoice } = await deliveredInvoice();
    const refundId = await refundWholeItem(orderId);
    const note = (await issueCreditNoteForRefund({ refundId, reason: 'Return' }))!;
    expect(note.alreadyExisted).toBe(false);

    const cn = (await db.query.creditNotes.findFirst({ where: eq(creditNotes.id, note.creditNoteId) }))!;
    const refund = (await db.query.refunds.findFirst({ where: eq(refunds.id, refundId) }))!;
    expect(cn.creditNoteNumber).toMatch(/^CRN\/\d{4}\/\d{6}$/);
    expect(cn.issuedAt.getTime()).toBe(refund.createdAt.getTime());
    expect(cn.legalEntityId).toBe(invoice.legalEntityId);
    // The whole supply of that line comes back, to the paisa, head by head.
    expect(cn.subtotalReversedPaise).toBe(invoice.taxableValuePaise);
    expect(cn.cgstReversedPaise).toBe(invoice.cgstPaise);
    expect(cn.sgstReversedPaise).toBe(invoice.sgstPaise);
    expect(cn.igstReversedPaise).toBe(invoice.igstPaise);
    expect(cn.grandTotalReversedPaise).toBe(invoice.grandTotalPaise - invoice.roundOffPaise);

    // Idempotent per refund.
    const again = (await issueCreditNoteForRefund({ refundId, reason: 'Return' }))!;
    expect(again).toMatchObject({ creditNoteId: note.creditNoteId, alreadyExisted: true });

    await drainJobs();
    const stored = (await db.query.creditNotes.findFirst({ where: eq(creditNotes.id, note.creditNoteId) }))!;
    expect(stored.pdfKey).toBe(`documents/${invoice.legalEntityId}/${cn.id}.pdf`);
    expect(Buffer.from(memoryObjects.get(stored.pdfKey!)!.body).subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('a goodwill refund with no item lines reverses no supply, so it owes no credit note', async () => {
    const { orderId } = await deliveredInvoice();
    const refundId = await refundWholeItem(orderId, { goodwill: true });
    expect(await issueCreditNoteForRefund({ refundId, reason: 'Goodwill' })).toBeNull();
    expect(await db.select().from(creditNotes).where(eq(creditNotes.refundId, refundId))).toHaveLength(0);
  });

  it('works on an invoice issued before lines existed: the lines are written from the order, then credited', async () => {
    const { orderId, invoice } = await deliveredInvoice();
    // Simulate a document issued before lines existed. Documents are immutable, so the fixture steps outside
    // the triggers, exactly as a one-off data repair would.
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.delete(invoiceLines).where(eq(invoiceLines.invoiceId, invoice.id));
    });
    const refundId = await refundWholeItem(orderId);
    const note = (await issueCreditNoteForRefund({ refundId, reason: 'Return' }))!;
    const lines = await db.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, invoice.id));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.reduce((s, l) => s + l.taxableValuePaise, 0)).toBe(invoice.taxableValuePaise);
    expect(lines.reduce((s, l) => s + l.cgstPaise + l.sgstPaise + l.igstPaise, 0)).toBe(
      invoice.cgstPaise + invoice.sgstPaise + invoice.igstPaise,
    );
    const cn = (await db.query.creditNotes.findFirst({ where: eq(creditNotes.id, note.creditNoteId) }))!;
    expect(cn.subtotalReversedPaise).toBe(invoice.taxableValuePaise);
  });
});

describe('the database refuses to credit a line twice over', () => {
  it('a second full credit of the same line is rejected, however it is attempted', async () => {
    const { invoice } = await deliveredInvoice();
    const [line] = await db.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, invoice.id));
    const credit = (qty: number) =>
      db.transaction((tx) =>
        insertCreditNote(tx, { parentInvoiceId: invoice.id, reason: 't', issuedAt: new Date(), picks: [{ invoiceLineId: line!.id, qty }] }),
      );
    await credit(line!.qty);
    await expect(credit(1)).rejects.toThrow();
  });

  it('two racing credit notes for the same line: exactly one lands', async () => {
    const { invoice } = await deliveredInvoice();
    const [line] = await db.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, invoice.id));
    const race = await raceAll(4, () =>
      db.transaction((tx) =>
        insertCreditNote(tx, { parentInvoiceId: invoice.id, reason: 't', issuedAt: new Date(), picks: [{ invoiceLineId: line!.id, qty: line!.qty }] }),
      ),
    );
    expect(race.fulfilled).toHaveLength(1);
    expect(race.rejected).toHaveLength(3);
    const notes = await db.select().from(creditNotes).where(eq(creditNotes.parentInvoiceId, invoice.id));
    expect(notes).toHaveLength(1);
  });

  it('the trigger itself stops a hand-written over-credit that bypasses the writer', async () => {
    const { invoice } = await deliveredInvoice();
    const [line] = await db.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, invoice.id));
    const { creditNoteId } = await db.transaction((tx) =>
      insertCreditNote(tx, { parentInvoiceId: invoice.id, reason: 't', issuedAt: new Date(), picks: [{ invoiceLineId: line!.id, qty: 1 }] }),
    );
    const other = (await db.select().from(creditNotes).where(eq(creditNotes.id, creditNoteId)))[0]!;
    const over = db.insert(creditNoteLines).values({
      id: newId('cnl'), creditNoteId: other.id, invoiceLineId: line!.id, qty: line!.qty,
      taxableValuePaise: line!.taxableValuePaise, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, lineTotalPaise: line!.taxableValuePaise,
    });
    await expect(over).rejects.toThrow();
  });
});

describe('a counter return', () => {
  it('partial returns add up to the sale exactly: the last unit takes the remainder', async () => {
    const storeId = await makeStore({ posBillingEnabled: true });
    const token = (await makeAccount(storeId, 'owner')).token;
    const { variantId } = await makeVariant(storeId, { stock: 50, pricePaise: 33_333, name: 'Odd price' });
    const quote = await app.inject({ method: 'POST', url: '/api/v1/retailer/pos/quote', headers: bearer(token), payload: { lines: [{ variantId, qty: 3 }] } });
    const payable = JSON.parse(quote.body).data.payablePaise as number;
    const sale = await app.inject({
      method: 'POST', url: '/api/v1/retailer/pos/sales', headers: bearer(token),
      payload: { idempotencyKey: newId('idem'), lines: [{ variantId, qty: 3 }], tenders: [{ method: 'cash', amountPaise: payable, tenderedPaise: payable }] },
    });
    expect(sale.statusCode, sale.body).toBe(200);
    const saleId = JSON.parse(sale.body).data.saleId as string;
    const got = await app.inject({ method: 'GET', url: `/api/v1/retailer/pos/sales/${saleId}`, headers: bearer(token) });
    const item = JSON.parse(got.body).data.items[0] as { id: string; netLinePaise: number };

    const ret = async (qty: number) => {
      // The server prices the return (a share of what was paid, the last unit taking the remainder).
      const lines = [{ originalSaleItemId: item.id, qty }];
      const priced = await app.inject({ method: 'POST', url: `/api/v1/retailer/pos/sales/${saleId}/returns/quote`, headers: bearer(token), payload: { lines } });
      const amount = JSON.parse(priced.body).data.refundPaise as number;
      return app.inject({
        method: 'POST', url: `/api/v1/retailer/pos/sales/${saleId}/returns`, headers: bearer(token),
        payload: { idempotencyKey: newId('idem'), reason: 'r', lines: [{ originalSaleItemId: item.id, qty }], refundTenders: [{ method: 'cash', amountPaise: amount }] },
      });
    };
    expect((await ret(1)).statusCode).toBe(200);
    expect((await ret(1)).statusCode).toBe(200);
    expect((await ret(1)).statusCode).toBe(200);

    const sold = (await db.query.invoices.findFirst({ where: and(eq(invoices.posSaleId, saleId)) }))!;
    const notes = await db.select().from(creditNotes).where(eq(creditNotes.parentInvoiceId, sold.id)).orderBy(asc(creditNotes.sequenceNo));
    expect(notes).toHaveLength(3);
    for (const n of notes) expect(n.creditNoteNumber).toMatch(/^PCN\/\d{4}\/\d{6}$/);
    const sum = (f: (n: (typeof notes)[number]) => number) => notes.reduce((s, n) => s + f(n), 0);
    expect(sum((n) => n.subtotalReversedPaise)).toBe(sold.taxableValuePaise);
    expect(sum((n) => n.cgstReversedPaise)).toBe(sold.cgstPaise);
    expect(sum((n) => n.sgstReversedPaise)).toBe(sold.sgstPaise);
    // The invoice and its notes both carry the rupee round-off, so together they reverse exactly what was paid.
    expect(sum((n) => n.roundOffReversedPaise)).toBe(sold.roundOffPaise);
    expect(sum((n) => n.grandTotalReversedPaise)).toBe(sold.grandTotalPaise);
  });
});
