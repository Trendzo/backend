/**
 * The invoice PDF is drawn from the stored rows by the outbox, in an embedded font that has the rupee
 * sign (audit ENG-12, INV-L). The built-in PDF fonts have no U+20B9 and printed a box.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { invoices } from '@/db/schema/index.js';
import { BODY_FONT_FILE, BOLD_FONT_FILE, formatIstDate, renderInvoicePdf } from '@/shared/invoicing/pdf.js';
import { memoryObjects } from '@/shared/storage/drivers/memory.driver.js';
import { createMoneyWorld, drainJobs, driveToDelivered, placeOrder, retireOutboxBacklog } from './helpers/money-kit.js';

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

describe('fonts', () => {
  it('both embedded faces carry the rupee sign', async () => {
    const fontkit = await import('fontkit');
    for (const file of [BODY_FONT_FILE, BOLD_FONT_FILE]) {
      const font = fontkit.openSync(file) as { hasGlyphForCodePoint(cp: number): boolean };
      expect(font.hasGlyphForCodePoint(0x20b9), file).toBe(true);
    }
  });

  it('dates print in India time: 00:30 IST on 1 April is 1 Apr', () => {
    expect(formatIstDate(new Date('2027-03-31T19:00:00Z'))).toMatch(/^0?1 Apr 2027$/);
  });
});

describe('the rendered document', () => {
  it('draws a PDF from the stored rows once the outbox runs, privately, and a second run is harmless', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    await driveToDelivered(world, orderId); // drains the outbox, including document.render
    const invoice = (await db.query.invoices.findFirst({ where: and(eq(invoices.orderId, orderId), eq(invoices.kind, 'tax_invoice')) }))!;
    expect(invoice.pdfKey).toBe(`documents/${invoice.legalEntityId}/${invoice.id}.pdf`);
    const pdf = memoryObjects.get(invoice.pdfKey!)!;
    expect(pdf).toBeTruthy();
    expect(Buffer.from(pdf.body).subarray(0, 5).toString()).toBe('%PDF-');
    await drainJobs();
    expect((await db.query.invoices.findFirst({ where: eq(invoices.id, invoice.id) }))!.pdfKey).toBe(invoice.pdfKey);
  });

  it('renders a long invoice across pages without throwing', async () => {
    const lines = Array.from({ length: 60 }, (_, i) => ({
      description: `Item ${i + 1} ₹`, hsn: '6109', qty: 1, unitPricePaise: 1000, gstRateBp: 500,
      taxableValuePaise: 1000, cgstPaise: 25, sgstPaise: 25, igstPaise: 0, totalPaise: 1050,
    }));
    const buf = await renderInvoicePdf({
      title: 'TAX INVOICE', number: 'INV/2627/000001', issuedAt: new Date(),
      store: { legalName: 'S', address: 'A', gstin: '27AAFCK1234M1Z5', stateCode: 'MH' },
      consumer: { name: 'C', billingAddress: 'B', gstin: null },
      lines,
      totals: { subtotalPaise: 60000, discountPaise: 0, taxableValuePaise: 60000, cgstPaise: 1500, sgstPaise: 1500, igstPaise: 0, grandTotalPaise: 63000, paidByPlatformPaise: 1000 },
    });
    expect(buf.length).toBeGreaterThan(5000);
  });
});
