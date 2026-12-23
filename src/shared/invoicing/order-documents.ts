/**
 * The tax documents of one order as its customer sees them: the invoices issued for it and the credit notes that
 * reverse them, each with a short-lived signed link to its private PDF. Commission invoices are between ClosetX and
 * the retailer and never appear here.
 */
import { and, asc, eq, inArray } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { creditNotes, invoices } from '@/db/schema/index.js';
import { documentPdfUrl } from './document-url.js';

export async function listOrderDocuments(orderId: string) {
  const invoiceRows = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.orderId, orderId), inArray(invoices.kind, ['tax_invoice', 'supplementary_invoice'])))
    .orderBy(asc(invoices.issuedAt), asc(invoices.createdAt));
  const noteRows = invoiceRows.length
    ? await db
        .select()
        .from(creditNotes)
        .where(inArray(creditNotes.parentInvoiceId, invoiceRows.map((i) => i.id)))
        .orderBy(asc(creditNotes.issuedAt))
    : [];
  const numberOf = new Map(invoiceRows.map((i) => [i.id, i.invoiceNumber]));
  return {
    invoices: await Promise.all(
      invoiceRows.map(async (i) => ({
        id: i.id,
        number: i.invoiceNumber,
        kind: i.kind,
        issuedAt: i.issuedAt?.toISOString() ?? null,
        totalPaise: i.grandTotalPaise,
        pdfUrl: await documentPdfUrl(i),
      })),
    ),
    creditNotes: await Promise.all(
      noteRows.map(async (c) => ({
        id: c.id,
        number: c.creditNoteNumber,
        invoiceNumber: numberOf.get(c.parentInvoiceId) ?? null,
        issuedAt: c.issuedAt.toISOString(),
        totalPaise: c.grandTotalReversedPaise,
        pdfUrl: await documentPdfUrl(c),
      })),
    ),
  };
}
