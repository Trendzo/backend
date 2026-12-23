/**
 * The ONE writer of an invoice: number, header, lines and the PDF job, in the caller's transaction.
 *
 * Every invoice kind (tax, supplementary, counter bill, commission) goes through here, so they cannot
 * differ in how a number is taken, how the totals are derived, or when the PDF is drawn. The header is
 * the sum of its lines, computed here and nowhere else; the database re-checks the identities (see the
 * invoices / invoice_lines CHECKs).
 */
import { invoiceLines, invoices } from '@/db/schema/index.js';
import type { Executor } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { defaultUqc } from '@/shared/gst-portal/uqc.js';
import { newId } from '@/shared/ids.js';
import { computeTcs } from '@/shared/money/tcs.js';
import { enqueueJob } from '@/shared/jobs/outbox.js';
import { MoneyJobKind } from '@/shared/jobs/kinds.js';
import { listingTaxByItem } from './listing-tax.js';
import { nextDocumentNumber, type DocumentSeries } from './numbering.js';

export type InvoiceLineDraft = {
  orderItemId?: string | null;
  posSaleItemId?: string | null;
  /** For a service line (a commission): the order it is for. */
  orderId?: string | null;
  description: string;
  hsn: string | null;
  qty: number;
  unitPricePaise: number;
  /** Price before any discount the SELLER gave. */
  grossPaise: number;
  /** What the seller gave up. A discount a third party (ClosetX) funds is NOT in here. */
  discountPaise: number;
  gstRateBp: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
};

export type InvoiceParty = { name: string; address: string; gstin: string | null; stateCode?: string };

export type InvoiceDraft = {
  kind: typeof invoices.$inferInsert.kind;
  series: DocumentSeries;
  /** The date of the event the invoice records (delivery, sale). Decides the number's financial year. */
  issuedAt: Date;
  legalEntityId: string;
  storeId: string;
  source: { orderId: string } | { posSaleId: string } | { payoutId: string };
  heldItemId?: string | null;
  seller: InvoiceParty & { gstin: string; stateCode: string };
  recipient: InvoiceParty;
  taxSplitKind: 'intra_state' | 'inter_state';
  lines: InvoiceLineDraft[];
  /** Part of the total ClosetX pays the seller (a ClosetX-funded discount and the GST on it). */
  platformFundedPaise?: number;
  roundOffPaise?: number;
  /** TCS memo: withheld from the seller's payout, never added to what the buyer owes. */
  tcsRateBpSnap?: number;
};

export const lineTaxPaise = (l: Pick<InvoiceLineDraft, 'cgstPaise' | 'sgstPaise' | 'igstPaise'>) =>
  l.cgstPaise + l.sgstPaise + l.igstPaise;

export async function insertInvoice(
  tx: Executor,
  draft: InvoiceDraft,
): Promise<{ invoiceId: string; invoiceNumber: string }> {
  if (draft.lines.length === 0) throw new Error('An invoice needs at least one line');
  const sum = (pick: (l: InvoiceLineDraft) => number) => draft.lines.reduce((s, l) => s + pick(l), 0);
  const subtotalPaise = sum((l) => l.grossPaise);
  const discountPaise = sum((l) => l.discountPaise);
  const taxableValuePaise = subtotalPaise - discountPaise;
  const cgstPaise = sum((l) => l.cgstPaise);
  const sgstPaise = sum((l) => l.sgstPaise);
  const igstPaise = sum((l) => l.igstPaise);
  const roundOffPaise = draft.roundOffPaise ?? 0;
  const tcsRateBpSnap = draft.tcsRateBpSnap ?? 0;
  // Within the state the supply is made in the seller's state; across states, in the buyer's.
  const placeOfSupply = draft.taxSplitKind === 'intra_state' ? draft.seller.stateCode : draft.recipient.stateCode;
  if (!placeOfSupply) {
    throw new AppError(409, ErrorCode.InvalidState, 'The place of supply of an inter-state invoice is unknown: the buyer\'s state was not recorded');
  }

  const { fiscalYear, sequenceNo, number } = await nextDocumentNumber(tx, {
    legalEntityId: draft.legalEntityId,
    series: draft.series,
    issuedAt: draft.issuedAt,
  });
  const invoiceId = newId('inv');
  const listingTax = await listingTaxByItem(tx, draft.lines);
  await tx.insert(invoices).values({
    id: invoiceId,
    kind: draft.kind,
    legalEntityId: draft.legalEntityId,
    fiscalYear,
    series: draft.series,
    sequenceNo,
    invoiceNumber: number,
    calcVersion: 2,
    heldItemId: draft.heldItemId ?? null,
    ...draft.source,
    storeId: draft.storeId,
    consumerNameSnap: draft.recipient.name,
    consumerBillingAddressSnap: draft.recipient.address,
    consumerGstinSnap: draft.recipient.gstin,
    storeLegalNameSnap: draft.seller.name,
    storeAddressSnap: draft.seller.address,
    storeGstinSnap: draft.seller.gstin,
    storeStateCodeSnap: draft.seller.stateCode,
    subtotalPaise,
    discountPaise,
    taxableValuePaise,
    platformFundedPaise: draft.platformFundedPaise ?? 0,
    roundOffPaise,
    taxSplitKind: draft.taxSplitKind,
    placeOfSupply,
    cgstPaise,
    sgstPaise,
    igstPaise,
    tcsPaise: computeTcs(taxableValuePaise, tcsRateBpSnap),
    tcsRateBpSnap,
    grandTotalPaise: taxableValuePaise + cgstPaise + sgstPaise + igstPaise + roundOffPaise,
    pdfUrl: null,
    status: 'issued',
    issuedAt: draft.issuedAt,
  });
  await tx.insert(invoiceLines).values(
    draft.lines.map((l, i) => ({
      id: newId('invl'),
      invoiceId,
      lineNo: i + 1,
      orderItemId: l.orderItemId ?? null,
      posSaleItemId: l.posSaleItemId ?? null,
      orderId: l.orderId ?? null,
      description: l.description,
      hsn: l.hsn,
      uqc: listingTax(l)?.uqc ?? defaultUqc(l.hsn),
      qty: l.qty,
      unitPricePaise: l.unitPricePaise,
      grossPaise: l.grossPaise,
      discountPaise: l.discountPaise,
      taxableValuePaise: l.grossPaise - l.discountPaise,
      gstRateBp: l.gstRateBp,
      cgstPaise: l.cgstPaise,
      sgstPaise: l.sgstPaise,
      igstPaise: l.igstPaise,
      lineTotalPaise: l.grossPaise - l.discountPaise + lineTaxPaise(l),
    })),
  );
  // The PDF is drawn from the rows just written, by the outbox: it survives a crash and is retried.
  await enqueueJob(tx, { kind: MoneyJobKind.DocumentRender, subjectId: invoiceId });
  return { invoiceId, invoiceNumber: number };
}
