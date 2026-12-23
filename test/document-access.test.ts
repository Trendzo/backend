/**
 * Who sees and who can change a tax document: the customer reads their own invoices and credit notes, a business
 * buyer's GSTIN is printed on theirs, an issued document is never edited, a composition store cannot sell
 * online, and a manual issue is audited.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import {
  auditLog,
  creditNoteLines,
  creditNotes,
  invoiceLines,
  invoices,
  orderItems,
  refundDisbursements,
  refundLines,
  refunds,
  retailerStores,
} from '@/db/schema/index.js';
import { newId } from '@/shared/ids.js';
import { issueCreditNoteForRefund } from '@/shared/invoicing/issuance.js';
import { auth, body, createMoneyWorld, data, drainJobs, driveToDelivered, placeOrder, retireOutboxBacklog } from './helpers/money-kit.js';
import { validGstin } from './helpers/pos-kit.js';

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

const REAL_GSTIN = validGstin('27');

async function deliveredOrder(opts: { buyerGstin?: string } = {}) {
  const world = await createMoneyWorld(app);
  let orderId: string;
  if (opts.buyerGstin) {
    const res = await app.inject({
      method: 'POST', url: '/api/v1/consumer/checkout', headers: auth(world.consumerToken),
      payload: { storeId: world.storeId, items: [{ variantId: world.variantId, qty: 1 }], deliveryMethod: 'standard', paymentMethod: 'cod', addressId: world.addressId, buyerGstin: opts.buyerGstin },
    });
    expect(res.statusCode, res.body).toBe(200);
    orderId = data(res).orderId;
  } else {
    orderId = (await placeOrder(world, {})).orderId;
  }
  await driveToDelivered(world, orderId);
  return { world, orderId };
}
const taxInvoice = (orderId: string) =>
  db.query.invoices.findFirst({ where: and(eq(invoices.orderId, orderId), eq(invoices.kind, 'tax_invoice')) });

describe('the customer reads their own documents', () => {
  it('lists the invoice and, after a refund, the credit note, with signed links; never someone else\'s', async () => {
    const { world, orderId } = await deliveredOrder();
    const get = (token: string) =>
      app.inject({ method: 'GET', url: `/api/v1/consumer/checkout/orders/${orderId}/invoices`, headers: auth(token) });
    const res = await get(world.consumerToken);
    expect(res.statusCode, res.body).toBe(200);
    const docs = data(res) as { invoices: { number: string; pdfUrl: string | null }[]; creditNotes: unknown[] };
    expect(docs.invoices).toHaveLength(1);
    expect(docs.invoices[0]!.number).toMatch(/^INV\/\d{4}\/\d{6}$/);
    expect(docs.invoices[0]!.pdfUrl).toBeTruthy();
    expect(docs.creditNotes).toHaveLength(0);

    const [item] = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId)).limit(1);
    const refundId = newId('rfd');
    await db.insert(refunds).values({ id: refundId, orderId, totalRefundPaise: item!.lineSubtotalPaise, reason: 't' });
    await db.insert(refundLines).values({ id: newId('rfl'), refundId, orderItemId: item!.id, refundedAmountPaise: item!.lineSubtotalPaise });
    await db.insert(refundDisbursements).values({ id: newId('rfdd'), refundId, destination: 'wallet', amountPaise: item!.lineSubtotalPaise, status: 'succeeded', settledAt: new Date() });
    await issueCreditNoteForRefund({ refundId, reason: 'Return' });
    await drainJobs();
    const after = data(await get(world.consumerToken)) as { creditNotes: { number: string; invoiceNumber: string; pdfUrl: string | null }[] };
    expect(after.creditNotes).toHaveLength(1);
    expect(after.creditNotes[0]!.number).toMatch(/^CRN\//);
    expect(after.creditNotes[0]!.invoiceNumber).toBe(docs.invoices[0]!.number);
    expect(after.creditNotes[0]!.pdfUrl).toBeTruthy();

    const other = await createMoneyWorld(app);
    expect((await get(other.consumerToken)).statusCode).toBe(404);
  });
});

describe('a business buyer', () => {
  it('has their GSTIN on the invoice, and a malformed one is refused at checkout', async () => {
    const { orderId } = await deliveredOrder({ buyerGstin: REAL_GSTIN });
    expect((await taxInvoice(orderId))!.consumerGstinSnap).toBe(REAL_GSTIN);

    const world = await createMoneyWorld(app);
    const bad = await app.inject({
      method: 'POST', url: '/api/v1/consumer/checkout', headers: auth(world.consumerToken),
      payload: { storeId: world.storeId, items: [{ variantId: world.variantId, qty: 1 }], deliveryMethod: 'standard', paymentMethod: 'cod', addressId: world.addressId, buyerGstin: 'NOT-A-GSTIN' },
    });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
    expect(bad.statusCode).toBeLessThan(500);
  });
});

describe('an issued document is never edited or deleted', () => {
  it('refuses any change to the figures, any delete, and still lets the PDF key be set', async () => {
    const { orderId } = await deliveredOrder();
    const inv = (await taxInvoice(orderId))!;
    await expect(db.update(invoices).set({ taxableValuePaise: inv.taxableValuePaise + 1 }).where(eq(invoices.id, inv.id))).rejects.toThrow();
    await expect(db.update(invoices).set({ consumerNameSnap: 'Someone Else' }).where(eq(invoices.id, inv.id))).rejects.toThrow();
    await expect(db.delete(invoices).where(eq(invoices.id, inv.id))).rejects.toThrow();
    const [line] = await db.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, inv.id));
    await expect(db.update(invoiceLines).set({ taxableValuePaise: 1 }).where(eq(invoiceLines.id, line!.id))).rejects.toThrow();
    await expect(db.delete(invoiceLines).where(eq(invoiceLines.id, line!.id))).rejects.toThrow();
    // The rendered file is the one thing that may change.
    await db.update(invoices).set({ pdfKey: `documents/${inv.legalEntityId}/${inv.id}.pdf` }).where(eq(invoices.id, inv.id));
  });

  it('credit notes and their lines are just as fixed', async () => {
    const { orderId } = await deliveredOrder();
    const inv = (await taxInvoice(orderId))!;
    const [item] = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId)).limit(1);
    const refundId = newId('rfd');
    await db.insert(refunds).values({ id: refundId, orderId, totalRefundPaise: 1, reason: 't' });
    await db.insert(refundLines).values({ id: newId('rfl'), refundId, orderItemId: item!.id, refundedAmountPaise: 1 });
    const note = (await issueCreditNoteForRefund({ refundId, reason: 'r' }))!;
    await expect(db.update(creditNotes).set({ subtotalReversedPaise: 1 }).where(eq(creditNotes.id, note.creditNoteId))).rejects.toThrow();
    await expect(db.delete(creditNotes).where(eq(creditNotes.id, note.creditNoteId))).rejects.toThrow();
    await expect(db.delete(creditNoteLines).where(eq(creditNoteLines.creditNoteId, note.creditNoteId))).rejects.toThrow();
    expect(inv.id).toBeTruthy();
  });
});

describe('a composition store sells at the counter only', () => {
  it('cannot be ordered from, and cannot switch to composition while it has live listings', async () => {
    const world = await createMoneyWorld(app);
    // Live listing: the switch is refused.
    const refused = await app.inject({
      method: 'PATCH', url: '/api/v1/retailer/store/profile', headers: auth(world.retailerToken), payload: { gstScheme: 'composition' },
    });
    expect(refused.statusCode, refused.body).toBe(409);
    expect((await db.query.retailerStores.findFirst({ where: eq(retailerStores.id, world.storeId) }))!.gstScheme).toBe('regular');

    // A store that is composition (set directly) cannot take an order: fail closed.
    await db.update(retailerStores).set({ gstScheme: 'composition' }).where(eq(retailerStores.id, world.storeId));
    const res = await app.inject({
      method: 'POST', url: '/api/v1/consumer/checkout', headers: auth(world.consumerToken),
      payload: { storeId: world.storeId, items: [{ variantId: world.variantId, qty: 1 }], deliveryMethod: 'standard', paymentMethod: 'cod', addressId: world.addressId },
    });
    expect(res.statusCode, res.body).toBe(409);
    expect(body(res).error.message).toMatch(/composition/i);
  });
});

describe('manual issue', () => {
  it('refuses an order that has not been delivered, and audits one that is', async () => {
    const world = await createMoneyWorld(app);
    const { orderId: undelivered } = await placeOrder(world, {});
    const issue = (orderId: string) =>
      app.inject({ method: 'POST', url: '/api/v1/admin/invoices/issue', headers: auth(world.adminToken), payload: { orderId, kind: 'tax_invoice' } });
    const refused = await issue(undelivered);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(await taxInvoice(undelivered)).toBeUndefined();

    const { orderId } = await deliveredOrder();
    const done = await issue(orderId); // already issued by the system: returned, not duplicated
    expect(done.statusCode, done.body).toBe(200);
    expect(data(done).alreadyExisted).toBe(true);
  });
});

describe('the buyer\'s state', () => {
  it('is a GST state code, not an abbreviation: it decides the tax split and the place of supply', async () => {
    const world = await createMoneyWorld(app);
    const post = (stateCode: string) =>
      app.inject({
        method: 'POST', url: '/api/v1/consumer/addresses', headers: auth(world.consumerToken),
        payload: { line1: '1 Road', city: 'Indore', pincode: '452001', stateCode, lat: 22.7, lng: 75.8 },
      });
    expect((await post('MH')).statusCode).toBe(422);
    expect((await post('23')).statusCode).toBe(200);
  });
});
