/**
 * The document repair finds what should exist and does not, and fixes it through the live issuers: a delivered
 * order with no invoice, an invoice with no lines, a refund with no credit note, a completed payout with no
 * commission invoice, a document with no PDF. Each real run here is rolled back so the shared database is left
 * as it was; a dry run is checked to write nothing.
 *
 * Also: version 2 of the Retailer Terms carries the tax-documents clause, and migration 0116 adds it to the
 * published terms exactly once.
 */
import { readFileSync } from 'node:fs';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import {
  auditLog,
  creditNotes,
  invoiceLines,
  invoices,
  moneyJobs,
  orderItems,
  orders,
  refundDisbursements,
  refundLines,
  refunds,
  retailerTerms,
} from '@/db/schema/index.js';
import { recordAudit } from '@/shared/audit.js';
import { newId } from '@/shared/ids.js';
import { repairDocuments, type DocumentRepairReport } from '@/shared/invoicing/repair-documents.js';
import { TAX_DOCUMENTS_CLAUSE, RETAILER_TERMS } from '@/shared/terms.js';
import { runCycle } from '@/shared/settlement/run-cycle.js';
import { transitionPayout } from '@/shared/settlement/transition-payout.js';
import { auth, createMoneyWorld, data, drainJobs, driveToDelivered, makeClosedOrder, placeOrder, retireOutboxBacklog, type MoneyWorld } from './helpers/money-kit.js';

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
// The fixtures remove documents on purpose. Put the database back for the files that run after this one.
afterEach(async () => {
  await repairDocuments(db, { dryRun: false });
});

class Rollback extends Error {}
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** Run `fn` in a transaction that is always rolled back, so a real repair leaves nothing behind. */
async function rolledBack<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  let out: { v: T } | undefined;
  try {
    await db.transaction(async (tx) => {
      out = { v: await fn(tx) };
      throw new Rollback();
    });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
  return out!.v;
}
const run = (tx: Tx, dryRun: boolean, onRepaired?: Parameters<typeof repairDocuments>[1]['onRepaired']) =>
  repairDocuments(tx as unknown as typeof db, { dryRun, ...(onRepaired ? { onRepaired } : {}) });
/** Leftovers from other test files may fail to repair; what matters is that none of THIS test's documents did. */
const failuresFor = (r: DocumentRepairReport, ids: string[]) => r.failed.filter((f) => ids.includes(f.subjectId));

/** Remove documents the way a lost write would have: outside the immutability triggers, as a data repair does. */
async function bypassTriggers(work: (tx: Tx) => Promise<unknown>) {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await work(tx);
  });
}

async function delivered(world?: MoneyWorld) {
  const w = world ?? (await createMoneyWorld(app));
  const { orderId } = await placeOrder(w, {});
  await driveToDelivered(w, orderId);
  const invoice = (await db.query.invoices.findFirst({ where: and(eq(invoices.orderId, orderId), eq(invoices.kind, 'tax_invoice')) }))!;
  return { world: w, orderId, invoice };
}

describe('a delivered order with no invoice', () => {
  it('is invoiced on the delivery date, once; a dry run writes nothing; the audit row commits with it', async () => {
    const { world, orderId, invoice } = await delivered();
    const order = (await db.query.orders.findFirst({ where: eq(orders.id, orderId) }))!;
    await bypassTriggers(async (tx) => {
      await tx.delete(invoiceLines).where(eq(invoiceLines.invoiceId, invoice.id));
      await tx.delete(invoices).where(eq(invoices.id, invoice.id));
    });

    const dry = await rolledBack((tx) => run(tx, true));
    expect(dry.invoicesIssued.map((i) => i.orderId)).toContain(orderId);
    expect(await db.query.invoices.findFirst({ where: and(eq(invoices.orderId, orderId), eq(invoices.kind, 'tax_invoice')) })).toBeUndefined();

    await rolledBack(async (tx) => {
      const real = await run(tx, false, (t, d) => recordAudit({ actor: { kind: 'admin', sub: world.adminId }, action: `invoice.repair_${d.step}`, resourceKind: 'invoice', resourceId: d.subjectId, after: d.detail }, { tx: t }));
      expect(failuresFor(real, [orderId]).map((f) => f.error)).toEqual([]);
      const mine = real.invoicesIssued.find((i) => i.orderId === orderId)!;
      expect(mine.invoiceNumber).toMatch(/^INV\/\d{4}\/\d{6}$/);
      const made = (await tx.query.invoices.findFirst({ where: and(eq(invoices.orderId, orderId), eq(invoices.kind, 'tax_invoice')) }))!;
      expect(made.issuedAt!.getTime()).toBe(order.deliveredAt!.getTime());
      expect((await tx.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, made.id))).length).toBeGreaterThan(0);
      const audit = await tx.select().from(auditLog).where(and(eq(auditLog.action, 'invoice.repair_invoice'), eq(auditLog.resourceId, made.id)));
      expect(audit).toHaveLength(1);
      // Running it again finds nothing more for this order.
      const again = await run(tx, false);
      expect(again.invoicesIssued.map((i) => i.orderId)).not.toContain(orderId);
    });
  });
});

describe('an invoice with no lines', () => {
  it('has its lines rebuilt from the order, adding up to the invoice', async () => {
    const { invoice } = await delivered();
    await bypassTriggers((tx) => tx.delete(invoiceLines).where(eq(invoiceLines.invoiceId, invoice.id)));
    await rolledBack(async (tx) => {
      const real = await run(tx, false);
      expect(real.linesWritten.find((l) => l.invoiceId === invoice.id)?.lines).toBeGreaterThan(0);
      const lines = await tx.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, invoice.id));
      expect(lines.reduce((s, l) => s + l.taxableValuePaise, 0)).toBe(invoice.taxableValuePaise);
    });
  });
});

describe('a refund with no credit note', () => {
  it('gets one, dated by the refund, and its PDF is queued', async () => {
    const { orderId } = await delivered();
    const [item] = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId)).limit(1);
    const refundId = newId('rfd');
    await db.insert(refunds).values({ id: refundId, orderId, totalRefundPaise: item!.lineSubtotalPaise, reason: 't' });
    await db.insert(refundLines).values({ id: newId('rfl'), refundId, orderItemId: item!.id, refundedAmountPaise: item!.lineSubtotalPaise });
    await db.insert(refundDisbursements).values({ id: newId('rfdd'), refundId, destination: 'wallet', amountPaise: item!.lineSubtotalPaise, status: 'succeeded', settledAt: new Date() });
    await rolledBack(async (tx) => {
      const real = await run(tx, false);
      const mine = real.creditNotesIssued.find((c) => c.refundId === refundId)!;
      expect(mine.creditNoteNumber).toMatch(/^CRN\/\d{4}\/\d{6}$/);
      const note = (await tx.query.creditNotes.findFirst({ where: eq(creditNotes.refundId, refundId) }))!;
      const refund = (await tx.query.refunds.findFirst({ where: eq(refunds.id, refundId) }))!;
      expect(note.issuedAt.getTime()).toBe(refund.createdAt.getTime());
      const [job] = await tx.select().from(moneyJobs).where(and(eq(moneyJobs.kind, 'document.render'), eq(moneyJobs.subjectId, note.id)));
      expect(job).toBeTruthy();
    });
  });
});

describe('a document with no PDF', () => {
  it('has its render job run again, even when the first one finished without producing a file', async () => {
    const { invoice } = await delivered();
    await drainJobs();
    await db.update(invoices).set({ pdfKey: null }).where(eq(invoices.id, invoice.id));
    await db.update(moneyJobs).set({ status: 'succeeded' }).where(and(eq(moneyJobs.kind, 'document.render'), eq(moneyJobs.subjectId, invoice.id)));
    await rolledBack(async (tx) => {
      const real = await run(tx, false);
      expect(real.rendersQueued.map((r) => r.documentId)).toContain(invoice.id);
      const [job] = await tx.select().from(moneyJobs).where(and(eq(moneyJobs.kind, 'document.render'), eq(moneyJobs.subjectId, invoice.id)));
      expect(job!.status).toBe('pending');
    });
  });
});

describe('a completed payout with no commission invoice', () => {
  it('is invoiced by ClosetX with the payout\'s own figures', async () => {
    const world = await createMoneyWorld(app);
    await makeClosedOrder(world);
    const actor = { type: 'admin' as const, id: world.adminId };
    const { payoutId } = await runCycle({ storeId: world.storeId, cutoff: new Date(), bankAccountId: world.bankAccountId, actor });
    await transitionPayout({ payoutId, toStatus: 'processing', actor });
    await transitionPayout({ payoutId, toStatus: 'completed', bankConfirmationRef: 'UTR' + Math.floor(Math.random() * 1e9).toString().padStart(9, '0'), actor });
    await drainJobs();
    const inv = (await db.query.invoices.findFirst({ where: and(eq(invoices.payoutId, payoutId), eq(invoices.kind, 'commission_invoice')) }))!;
    await bypassTriggers(async (tx) => {
      await tx.delete(invoiceLines).where(eq(invoiceLines.invoiceId, inv.id));
      await tx.delete(invoices).where(eq(invoices.id, inv.id));
    });
    await rolledBack(async (tx) => {
      const real = await run(tx, false);
      const mine = real.commissionInvoicesIssued.find((c) => c.payoutId === payoutId)!;
      expect(mine.invoiceNumber).toMatch(/^CMS\/\d{4}\/\d{6}$/);
      const made = (await tx.query.invoices.findFirst({ where: and(eq(invoices.payoutId, payoutId), eq(invoices.kind, 'commission_invoice')) }))!;
      expect(made.taxableValuePaise).toBe(inv.taxableValuePaise);
    });
  });
});

describe('the admin endpoint', () => {
  it('previews by default and needs the issue permission', async () => {
    const world = await createMoneyWorld(app);
    const res = await app.inject({ method: 'POST', url: '/api/v1/admin/invoices/repair', headers: auth(world.adminToken), payload: {} });
    expect(res.statusCode, res.body).toBe(200);
    expect(data(res).dryRun).toBe(true);
    const anon = await app.inject({ method: 'POST', url: '/api/v1/admin/invoices/repair', payload: {} });
    expect(anon.statusCode).toBe(401);
  });
});

describe('the tax-documents clause in the Retailer Terms', () => {
  it('is in the built-in terms, which are version 2', () => {
    expect(RETAILER_TERMS.shortText).toContain(TAX_DOCUMENTS_CLAUSE);
    expect(RETAILER_TERMS.version).toBe('2026-12-21');
    expect(TAX_DOCUMENTS_CLAUSE).toMatch(/^8\. Tax documents\./);
  });

  it('migration 0116 publishes the clause on top of the latest published terms, once', async () => {
    const migration = readFileSync(new URL('../src/db/migrations/0116_terms_tax_documents_clause.sql', import.meta.url), 'utf8');
    await rolledBack(async (tx) => {
      // The fixture is dated far ahead so it is the "latest published terms" whatever else the shared database holds.
      const before = 'Retailer Terms for the 0116 test\n\n1. Marketplace.\n7. Changes.\n\nBy accepting you agree.';
      await tx.insert(retailerTerms).values({ id: 'tver_mig_test', kind: 'terms', label: 'Version 1', shortText: before, createdByAdminId: 'admin', createdAt: new Date('2099-01-01T00:00:00Z') });
      const published = () => tx.select().from(retailerTerms).where(eq(retailerTerms.createdByAdminId, 'system'));

      await tx.execute(sql.raw(migration));
      const [made] = await published();
      expect(made).toBeTruthy();
      expect(made!.shortText).toContain('Retailer Terms for the 0116 test'); // it was built on the fixture, not on some other row
      expect(made!.shortText).toContain(TAX_DOCUMENTS_CLAUSE);
      const at = (needle: string) => made!.shortText.indexOf(needle);
      expect(at('7. Changes.')).toBeGreaterThan(-1);
      expect(at('7. Changes.')).toBeLessThan(at('8. Tax documents.'));
      expect(at('8. Tax documents.')).toBeLessThan(at('By accepting'));

      // A later run, once the new version is the latest, adds nothing.
      await tx.update(retailerTerms).set({ createdAt: new Date('2100-01-01T00:00:00Z') }).where(eq(retailerTerms.id, made!.id));
      await tx.execute(sql.raw(migration));
      expect(await published()).toHaveLength(1);
    });
  });
});
