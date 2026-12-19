/**
 * CHARACTERIZATION TESTS: invoice numbering and document storage (audit INV-C1, INV-M2, ENG-5).
 * Pin today's behaviour, defects included; rewrite deliberately when a phase fixes one.
 */
import { inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { invoices } from '@/db/schema/index.js';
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

describe('INV-C1: two sellers get the same invoice number and therefore the same PDF object', () => {
  it('each legal entity restarts at 00001, and the stored pdf_url collides', async () => {
    const worldA = await createMoneyWorld(app);
    const worldB = await createMoneyWorld(app);
    const a = await placeOrder(worldA, {});
    const b = await placeOrder(worldB, {});
    await driveToDelivered(worldA, a.orderId);
    await driveToDelivered(worldB, b.orderId);

    const rows = await db
      .select()
      .from(invoices)
      .where(inArray(invoices.orderId, [a.orderId, b.orderId]));
    const taxInvoices = rows.filter((r) => r.kind === 'tax_invoice');
    expect(taxInvoices).toHaveLength(2);
    const [first, second] = taxInvoices;
    expect(first!.legalEntityId).not.toBe(second!.legalEntityId);
    expect(first!.invoiceNumber).toBe(second!.invoiceNumber);
    if (first!.pdfUrl && second!.pdfUrl) expect(first!.pdfUrl).toBe(second!.pdfUrl);
  });
});
