/**
 * Commission invoices: ClosetX (seller) -> the retailer, so the store can claim input tax credit.
 *
 * ONE invoice per store per payout cycle, issued when the payout completes (a cancelled or failed payout
 * never completes, so it is never invoiced). Its figures are the payout's own per-order rows
 * (`payout_orders`), so the invoice, the payout statement and the TCS/commission reports cannot disagree.
 * One line per order keeps each order's commission reversible on its own.
 *
 * A refund after the payout lowers the commission the order owes (the payout recovery already nets it).
 * `reconcileCommissionCredit` raises the matching credit note against that order's line.
 */
import { invoiceParty, sellerStateCode } from '@/shared/store/seller-identity.js';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import {
  creditNoteLines,
  invoiceLines,
  invoices,
  payoutOrders,
  payouts,
  refunds,
  retailerStores,
} from '@/db/schema/index.js';
import { inTransaction, type DbOrTx, type Executor, type Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { documentPdfUrl } from '@/shared/invoicing/document-url.js';
import { insertCreditNote } from '@/shared/invoicing/credit-note.js';
import { insertInvoice, type InvoiceLineDraft } from '@/shared/invoicing/insert-invoice.js';
import { DocumentSeries } from '@/shared/invoicing/numbering.js';
import { MoneyJobKind } from '@/shared/jobs/kinds.js';
import { enqueueJob } from '@/shared/jobs/outbox.js';
import { getPlatformEntity } from '@/shared/platform-entity.js';
import { loadSettlementOrders, readSettlementRules } from './load.js';
import { computeOrderSettlement } from './order-settlement.js';

const COMMISSION_SAC = '9985';

export type IssueCommissionInvoiceResult = {
  invoiceId: string;
  invoiceNumber: string;
  alreadyExisted: boolean;
  pdfUrl: string | null;
};

/** Called in the transaction that completes a payout, so "completed but never invoiced" cannot happen. */
export async function enqueueCommissionInvoice(tx: Executor, payoutId: string): Promise<void> {
  await enqueueJob(tx, { kind: MoneyJobKind.PayoutCommissionInvoice, subjectId: payoutId });
}

/** Tax of one line split by place of supply: equal CGST/SGST halves within the state, IGST across. */
function splitTax(taxPaise: number, intra: boolean) {
  if (!intra) return { cgstPaise: 0, sgstPaise: 0, igstPaise: taxPaise };
  const cgstPaise = Math.floor(taxPaise / 2);
  return { cgstPaise, sgstPaise: taxPaise - cgstPaise, igstPaise: 0 };
}

export async function issueCommissionInvoiceForPayout(input: {
  payoutId: string;
  tx?: DbOrTx;
}): Promise<IssueCommissionInvoiceResult | null> {
  return await inTransaction(input.tx ?? db, async (tx) => {
    const existing = await tx.query.invoices.findFirst({
      where: and(eq(invoices.payoutId, input.payoutId), eq(invoices.kind, 'commission_invoice')),
    });
    if (existing) {
      return {
        invoiceId: existing.id,
        invoiceNumber: existing.invoiceNumber,
        alreadyExisted: true,
        pdfUrl: await documentPdfUrl(existing),
      };
    }
    const payout = await tx.query.payouts.findFirst({ where: eq(payouts.id, input.payoutId) });
    if (!payout) throw new AppError(404, ErrorCode.NotFound, 'Payout not found');
    if (payout.status !== 'completed') {
      throw new AppError(409, ErrorCode.InvalidState, 'Only a completed payout is invoiced');
    }
    const store = await tx.query.retailerStores.findFirst({ where: eq(retailerStores.id, payout.storeId) });
    if (!store) throw new AppError(404, ErrorCode.NotFound, 'Store not found');

    // Orders whose commission was already invoiced one by one (the interim, per-order invoices) stay on those.
    const claimed = await tx.select().from(payoutOrders).where(eq(payoutOrders.payoutId, payout.id)).orderBy(payoutOrders.orderId);
    const alreadyBilled = claimed.length
      ? new Set(
          (
            await tx
              .select({ orderId: invoices.orderId })
              .from(invoices)
              .where(and(eq(invoices.kind, 'commission_invoice'), inArray(invoices.orderId, claimed.map((c) => c.orderId))))
          ).map((r) => r.orderId),
        )
      : new Set<string | null>();
    const rows = claimed.filter((c) => c.commissionPaise > 0n && !alreadyBilled.has(c.orderId));
    if (rows.length === 0) return null;

    const platform = getPlatformEntity();
    const rules = await readSettlementRules(tx);
    const intra = sellerStateCode(store) === platform.stateCode;
    const lines: InvoiceLineDraft[] = rows.map((r) => {
      const commission = Number(r.commissionPaise);
      return {
        orderId: r.orderId,
        description: `Platform commission for order ${r.orderId}`,
        hsn: COMMISSION_SAC,
        qty: 1,
        unitPricePaise: commission,
        grossPaise: commission,
        discountPaise: 0,
        gstRateBp: rules.commissionGstRateBp,
        ...splitTax(Number(r.commissionTaxPaise), intra),
      };
    });

    const { invoiceId, invoiceNumber } = await insertInvoice(tx, {
      kind: 'commission_invoice',
      series: DocumentSeries.commissionInvoice,
      issuedAt: payout.completedAt ?? new Date(),
      legalEntityId: platform.legalEntityId,
      storeId: store.id,
      source: { payoutId: payout.id },
      seller: { name: platform.name, address: platform.address, gstin: platform.gstin, stateCode: platform.stateCode },
      recipient: invoiceParty(store),
      taxSplitKind: intra ? 'intra_state' : 'inter_state',
      lines,
    });

    // A refund that landed between the payout and its completion already lowered the commission.
    const refunded = await tx
      .selectDistinct({ orderId: refunds.orderId })
      .from(refunds)
      .where(and(inArray(refunds.orderId, rows.map((r) => r.orderId)), eq(refunds.status, 'succeeded')));
    for (const { orderId } of refunded) await reconcileCommissionCredit(tx, orderId);
    return { invoiceId, invoiceNumber, alreadyExisted: false, pdfUrl: null };
  });
}

/**
 * Reverse, with a credit note, the commission an order no longer owes after a refund that came after its
 * payout. Cumulative and idempotent: the target is "what the payout charged minus what the order settles to
 * now", the note is the difference to what was already credited. Per-order lock + the credit-line trigger
 * keep two concurrent runs from crediting twice.
 */
export async function reconcileCommissionCredit(tx: Tx, orderId: string): Promise<string | null> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`commission-credit:${orderId}`}))`);
  const [claim] = await tx.select().from(payoutOrders).where(eq(payoutOrders.orderId, orderId)).limit(1);
  if (!claim) return null;
  const invoice = await tx.query.invoices.findFirst({
    where: and(eq(invoices.payoutId, claim.payoutId), eq(invoices.kind, 'commission_invoice')),
  });
  if (!invoice) return null; // not invoiced yet: issuing the invoice reconciles
  const [line] = await tx
    .select()
    .from(invoiceLines)
    .where(and(eq(invoiceLines.invoiceId, invoice.id), eq(invoiceLines.orderId, orderId)))
    .limit(1);
  if (!line) return null; // billed on an interim per-order invoice

  const [loaded] = await loadSettlementOrders(tx, [orderId]);
  if (!loaded) return null;
  const fresh = computeOrderSettlement(loaded.order, await readSettlementRules(tx));
  const clamp = (v: number, max: number) => Math.max(0, Math.min(v, max));
  const targetTaxable = clamp(Number(claim.commissionPaise) - fresh.commissionPaise, line.taxableValuePaise);
  const lineTax = line.cgstPaise + line.sgstPaise + line.igstPaise;
  const targetTax = clamp(Number(claim.commissionTaxPaise) - fresh.commissionTaxPaise, lineTax);
  const intra = invoice.taxSplitKind === 'intra_state';
  const targetCgst = intra ? Math.floor(targetTax / 2) : 0;
  const target = {
    taxable: targetTaxable,
    cgst: targetCgst,
    sgst: intra ? targetTax - targetCgst : 0,
    igst: intra ? 0 : targetTax,
  };

  const [done] = await tx
    .select({
      taxable: sql<number>`coalesce(sum(${creditNoteLines.taxableValuePaise}), 0)::int`,
      cgst: sql<number>`coalesce(sum(${creditNoteLines.cgstPaise}), 0)::int`,
      sgst: sql<number>`coalesce(sum(${creditNoteLines.sgstPaise}), 0)::int`,
      igst: sql<number>`coalesce(sum(${creditNoteLines.igstPaise}), 0)::int`,
    })
    .from(creditNoteLines)
    .where(eq(creditNoteLines.invoiceLineId, line.id));
  const delta = {
    taxablePaise: Math.max(0, target.taxable - (done?.taxable ?? 0)),
    cgstPaise: Math.max(0, target.cgst - (done?.cgst ?? 0)),
    sgstPaise: Math.max(0, target.sgst - (done?.sgst ?? 0)),
    igstPaise: Math.max(0, target.igst - (done?.igst ?? 0)),
  };
  if (delta.taxablePaise + delta.cgstPaise + delta.sgstPaise + delta.igstPaise === 0) return null;

  const { creditNoteId } = await insertCreditNote(tx, {
    parentInvoiceId: invoice.id,
    reason: `Commission reversed: goods refunded after payout (order ${orderId})`,
    issuedAt: new Date(),
    picks: [{ invoiceLineId: line.id, amounts: delta }],
  });
  return creditNoteId;
}

/** Job entry for a refund that succeeded after its order was paid out. */
export async function reconcileCommissionCreditForRefund(refundId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const refund = await tx.query.refunds.findFirst({ where: eq(refunds.id, refundId), columns: { orderId: true } });
    if (refund) await reconcileCommissionCredit(tx, refund.orderId);
  });
}
