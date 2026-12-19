/**
 * CHARACTERIZATION TESTS: invoice numbering and document storage (audit INV-C1, INV-M2, ENG-5).
 * Pin today's behaviour, defects included; rewrite deliberately when a phase fixes one.
 */
import { inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { invoices } from '@/db/schema/index.js';
import { memoryObjects } from '@/shared/storage/drivers/memory.driver.js';
import { composeNumber, currentFiscalYear } from '@/shared/invoicing/numbering.js';
import { createMoneyWorld, driveToDelivered, placeOrder } from '../helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('numbering (pure)', () => {
  it('the default number is 17 characters, over the 16-character GST limit (CA to confirm rule 46)', () => {
    const n = composeNumber({ pattern: '{PREFIX}-{YYYY}-{SEQ}', prefix: 'INV', fiscalYear: '2026-27', sequenceNo: 1 });
    expect(n).toBe('INV-2026-27-00001');
    expect(n.length).toBe(17);
  });

  it('the fiscal year is cut on the UTC calendar: 00:30 IST on 1 April is still the old year', () => {
    // 2027-03-31T19:00:00Z is 2027-04-01 00:30 IST, the first moments of FY 2027-28.
    expect(currentFiscalYear(new Date('2027-03-31T19:00:00Z'))).toBe('2026-27');
  });
});

describe('INV-C1: two sellers with the same invoice number do not share a PDF object', () => {
  it('each PDF is a private object under its own legal entity and document id', async () => {
    const worldA = await createMoneyWorld(app);
    const worldB = await createMoneyWorld(app);
    const a = await placeOrder(worldA, {});
    const b = await placeOrder(worldB, {});
    await driveToDelivered(worldA, a.orderId);
    await driveToDelivered(worldB, b.orderId);

    // Rendering runs after the issuing transaction commits.
    const deadline = Date.now() + 5000;
    let taxInvoices: (typeof invoices.$inferSelect)[] = [];
    while (Date.now() < deadline) {
      const rows = await db
        .select()
        .from(invoices)
        .where(inArray(invoices.orderId, [a.orderId, b.orderId]));
      taxInvoices = rows.filter((r) => r.kind === 'tax_invoice');
      if (taxInvoices.length === 2 && taxInvoices.every((r) => r.pdfKey)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(taxInvoices).toHaveLength(2);
    const [first, second] = taxInvoices;
    // Numbers still repeat across sellers (each restarts at 1; fixed with the numbering rewrite)...
    expect(first!.legalEntityId).not.toBe(second!.legalEntityId);
    expect(first!.invoiceNumber).toBe(second!.invoiceNumber);
    // ...but the stored documents can never collide.
    expect(first!.pdfKey).toBe(`documents/${first!.legalEntityId}/${first!.id}.pdf`);
    expect(second!.pdfKey).toBe(`documents/${second!.legalEntityId}/${second!.id}.pdf`);
    expect(first!.pdfKey).not.toBe(second!.pdfKey);
    expect(first!.pdfUrl).toBeNull(); // no public URL is ever written for a new document
    expect(memoryObjects.has(first!.pdfKey!)).toBe(true);
    expect(memoryObjects.has(second!.pdfKey!)).toBe(true);
  });
});
