/**
 * Repair the tax documents that should exist and do not. Normally the outbox issues each one, retries it, and
 * dead-letters it for an admin; this finds what slipped past anyway (a job that ended without its effect, a
 * document written before lines or PDFs existed, a refund raised while the invoice was still pending):
 *
 *   1. a delivered order with no tax invoice;
 *   2. an invoice with no lines (issued before lines were recorded);
 *   3. a refund on invoiced items with no credit note;
 *   4. a completed payout with commission and no commission invoice;
 *   5. an issued document whose PDF was never drawn.
 *
 * Every repair goes through the SAME issuer the live flow uses, one document per transaction, so the result is
 * indistinguishable from the document having been issued on time (dated by the delivery or the refund, never by
 * today). Issuing is idempotent in the database, so a repair racing the outbox yields one document. A dry run
 * executes the same code and rolls each transaction back, so it cannot disagree with a real run.
 */
import { and, eq, inArray, isNotNull, isNull, notExists, sql } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { creditNotes, invoiceLines, invoices, moneyJobs, orders, payouts, refundLines, refunds } from '@/db/schema/index.js';
import type { Tx } from '@/shared/db/executor.js';
import { enqueueJob } from '@/shared/jobs/outbox.js';
import { MoneyJobKind } from '@/shared/jobs/kinds.js';
import { inRepairTx } from '@/shared/orders/repair-money.js';
import { issueCommissionInvoiceForPayout } from '@/shared/settlement/commission-invoice.js';
import { isStorageConfigured } from '@/shared/storage/index.js';
import { ensureInvoiceLines } from './ensure-lines.js';
import { issueCreditNoteForRefund, issueInvoiceForOrder } from './issuance.js';
import { SELLER_KINDS } from './gstr1.js';

export type DocumentRepairStep = 'invoice' | 'lines' | 'credit_note' | 'commission_invoice' | 'render';

export type DocumentRepairReport = {
  dryRun: boolean;
  invoicesIssued: Array<{ orderId: string; invoiceNumber: string }>;
  linesWritten: Array<{ invoiceId: string; lines: number }>;
  creditNotesIssued: Array<{ refundId: string; creditNoteNumber: string }>;
  commissionInvoicesIssued: Array<{ payoutId: string; invoiceNumber: string }>;
  rendersQueued: Array<{ documentId: string }>;
  failed: Array<{ step: DocumentRepairStep; subjectId: string; error: string }>;
};

/** Called inside each document's transaction after it was repaired, so its audit row commits with it. */
export type DocumentRepairHook = (tx: Tx, done: { step: DocumentRepairStep; subjectId: string; detail: Record<string, unknown> }) => Promise<void>;

/** Queue the PDF job; if it already ran (or died) without producing a file, run it again. */
async function requeueRender(tx: Tx, documentId: string) {
  const { created } = await enqueueJob(tx, { kind: MoneyJobKind.DocumentRender, subjectId: documentId });
  if (created) return;
  await tx
    .update(moneyJobs)
    .set({ status: 'pending', attempts: 0, nextRunAt: new Date(), lockedAt: null, updatedAt: new Date() })
    .where(and(eq(moneyJobs.kind, MoneyJobKind.DocumentRender), eq(moneyJobs.subjectId, documentId), inArray(moneyJobs.status, ['succeeded', 'dead'])));
}

export async function repairDocuments(database: typeof Db, opts: { dryRun: boolean; onRepaired?: DocumentRepairHook }): Promise<DocumentRepairReport> {
  const { dryRun } = opts;
  const report: DocumentRepairReport = { dryRun, invoicesIssued: [], linesWritten: [], creditNotesIssued: [], commissionInvoicesIssued: [], rendersQueued: [], failed: [] };
  const done: DocumentRepairHook = async (tx, d) => {
    if (!dryRun) await opts.onRepaired?.(tx, d);
  };
  const attempt = async (step: DocumentRepairStep, subjectId: string, work: (tx: Tx) => Promise<void>) => {
    try {
      await inRepairTx(database, dryRun, work);
    } catch (err) {
      report.failed.push({ step, subjectId, error: (err as Error).message });
    }
  };

  // 1 ── delivered, never invoiced ───────────────────────────────────────────────────────────
  const uninvoiced = await database
    .select({ id: orders.id })
    .from(orders)
    .where(
      and(
        isNotNull(orders.deliveredAt),
        inArray(orders.status, ['delivered', 'closed']),
        notExists(database.select({ one: sql`1` }).from(invoices).where(and(eq(invoices.orderId, orders.id), eq(invoices.kind, 'tax_invoice')))),
      ),
    );
  for (const o of uninvoiced) {
    await attempt('invoice', o.id, async (tx) => {
      const r = await issueInvoiceForOrder({ orderId: o.id, tx });
      if (r.alreadyExisted) return;
      report.invoicesIssued.push({ orderId: o.id, invoiceNumber: r.invoiceNumber });
      await done(tx, { step: 'invoice', subjectId: r.invoiceId, detail: { orderId: o.id, invoiceNumber: r.invoiceNumber } });
    });
  }

  // 2 ── invoice without lines ───────────────────────────────────────────────────────────────
  const lineless = await database
    .select()
    .from(invoices)
    .where(
      and(
        inArray(invoices.kind, [...SELLER_KINDS]),
        notExists(database.select({ one: sql`1` }).from(invoiceLines).where(eq(invoiceLines.invoiceId, invoices.id))),
      ),
    );
  for (const inv of lineless) {
    await attempt('lines', inv.id, async (tx) => {
      const lines = await ensureInvoiceLines(tx, inv);
      if (lines.length === 0) throw new Error('The invoice has no order or sale items to rebuild its lines from');
      report.linesWritten.push({ invoiceId: inv.id, lines: lines.length });
      await done(tx, { step: 'lines', subjectId: inv.id, detail: { lines: lines.length } });
    });
  }

  // 3 ── refund on invoiced items, no credit note ────────────────────────────────────────────
  const unnoted = await database
    .select({ id: refunds.id })
    .from(refunds)
    .where(
      and(
        notExists(database.select({ one: sql`1` }).from(creditNotes).where(eq(creditNotes.refundId, refunds.id))),
        sql`exists (select 1 from ${refundLines} where ${refundLines.refundId} = ${refunds.id})`,
        sql`exists (select 1 from ${invoices} where ${invoices.orderId} = ${refunds.orderId} and ${invoices.kind} = 'tax_invoice')`,
      ),
    );
  for (const r of unnoted) {
    await attempt('credit_note', r.id, async (tx) => {
      const note = await issueCreditNoteForRefund({ refundId: r.id, reason: 'Refund', tx });
      if (!note || note.alreadyExisted) return;
      report.creditNotesIssued.push({ refundId: r.id, creditNoteNumber: note.creditNoteNumber });
      await done(tx, { step: 'credit_note', subjectId: note.creditNoteId, detail: { refundId: r.id, creditNoteNumber: note.creditNoteNumber } });
    });
  }

  // 4 ── completed payout with commission, no commission invoice ─────────────────────────────
  const uncommissioned = await database
    .select({ id: payouts.id })
    .from(payouts)
    .where(
      and(
        eq(payouts.status, 'completed'),
        sql`${payouts.commissionPaise} > 0`,
        notExists(database.select({ one: sql`1` }).from(invoices).where(and(eq(invoices.payoutId, payouts.id), eq(invoices.kind, 'commission_invoice')))),
      ),
    );
  for (const p of uncommissioned) {
    await attempt('commission_invoice', p.id, async (tx) => {
      const r = await issueCommissionInvoiceForPayout({ payoutId: p.id, tx });
      if (!r || r.alreadyExisted) return;
      report.commissionInvoicesIssued.push({ payoutId: p.id, invoiceNumber: r.invoiceNumber });
      await done(tx, { step: 'commission_invoice', subjectId: r.invoiceId, detail: { payoutId: p.id, invoiceNumber: r.invoiceNumber } });
    });
  }

  // 5 ── issued, no PDF ──────────────────────────────────────────────────────────────────────
  if (isStorageConfigured()) {
    const noPdf = [
      ...(await database.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.status, 'issued'), isNull(invoices.pdfKey)))),
      ...(await database.select({ id: creditNotes.id }).from(creditNotes).where(isNull(creditNotes.pdfKey))),
    ];
    for (const d of noPdf) {
      await attempt('render', d.id, async (tx) => {
        await requeueRender(tx, d.id);
        report.rendersQueued.push({ documentId: d.id });
        await done(tx, { step: 'render', subjectId: d.id, detail: {} });
      });
    }
  }

  return report;
}
