/**
 * ClosetX's commission invoice: ONE per store per payout cycle, issued by ClosetX (its own identity and
 * numbers) when the payout completes, with figures taken from the payout's own rows. A refund after the
 * payout reverses the commission the order no longer owes, by credit note.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import {
  creditNoteLines,
  creditNotes,
  invoiceLines,
  invoices,
  orderItems,
  payoutOrders,
  payouts,
  refundDisbursements,
  refundLines,
  refunds,
  retailerStores,
} from '@/db/schema/index.js';
import { newId } from '@/shared/ids.js';
import { rollUpRefundStatus } from '@/shared/refunds/rollup.js';
import { issueCommissionInvoiceForPayout, reconcileCommissionCredit } from '@/shared/settlement/commission-invoice.js';
import { runCycle } from '@/shared/settlement/run-cycle.js';
import { transitionPayout } from '@/shared/settlement/transition-payout.js';
import { memoryObjects } from '@/shared/storage/drivers/memory.driver.js';
import { createMoneyWorld, drainJobs, makeClosedOrder, retireOutboxBacklog, type MoneyWorld } from './helpers/money-kit.js';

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

const actor = (w: MoneyWorld) => ({ type: 'admin' as const, id: w.adminId });
const UTR = 'UTR' + Math.floor(Math.random() * 1e9).toString().padStart(9, '0');

async function payout(world: MoneyWorld) {
  const { payoutId } = await runCycle({ storeId: world.storeId, cutoff: new Date(), bankAccountId: world.bankAccountId, actor: actor(world) });
  return payoutId;
}
async function complete(world: MoneyWorld, payoutId: string) {
  const row = (await db.query.payouts.findFirst({ where: eq(payouts.id, payoutId) }))!;
  if (row.status === 'pending') await transitionPayout({ payoutId, toStatus: 'processing', actor: actor(world) });
  await transitionPayout({ payoutId, toStatus: 'completed', bankConfirmationRef: UTR + payoutId.slice(-3).toUpperCase().replace(/[^A-Z0-9]/g, '0'), actor: actor(world) });
}
const commissionInvoice = (payoutId: string) =>
  db.query.invoices.findFirst({ where: and(eq(invoices.payoutId, payoutId), eq(invoices.kind, 'commission_invoice')) });

async function refundWholeItem(orderId: string) {
  const [item] = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId)).limit(1);
  const refundId = newId('rfd');
  await db.insert(refunds).values({ id: refundId, orderId, totalRefundPaise: item!.lineSubtotalPaise, reason: 'test' });
  await db.insert(refundLines).values({ id: newId('rfl'), refundId, orderItemId: item!.id, refundedAmountPaise: item!.lineSubtotalPaise });
  await db.insert(refundDisbursements).values({
    id: newId('rfdd'), refundId, destination: 'wallet', amountPaise: item!.lineSubtotalPaise, status: 'succeeded', settledAt: new Date(),
  });
  return refundId;
}

describe('one commission invoice per payout cycle', () => {
  it('is issued by ClosetX when the payout completes, not before, with the payout\'s own figures', async () => {
    const world = await createMoneyWorld(app);
    const a = await makeClosedOrder(world);
    const b = await makeClosedOrder(world);
    const payoutId = await payout(world);
    await drainJobs();
    expect(await commissionInvoice(payoutId)).toBeUndefined(); // pending: nothing issued yet
    await transitionPayout({ payoutId, toStatus: 'processing', actor: actor(world) });
    await drainJobs();
    expect(await commissionInvoice(payoutId)).toBeUndefined();

    await complete(world, payoutId);
    await drainJobs();
    const inv = (await commissionInvoice(payoutId))!;
    const p = (await db.query.payouts.findFirst({ where: eq(payouts.id, payoutId) }))!;
    expect(inv.legalEntityId).toBe('PLATFORM');
    expect(inv.invoiceNumber).toMatch(/^CMS\/\d{4}\/\d{6}$/);
    expect(inv.storeGstinSnap).toBe('27AAACC1206D1ZM'); // ClosetX is the seller
    expect(inv.consumerGstinSnap).toBe('27AAFCK1234M1Z5'); // the retailer is billed
    expect(inv.storeId).toBe(world.storeId);
    expect(inv.issuedAt!.getTime()).toBe(p.completedAt!.getTime());
    // The invoice IS the payout's commission, to the paisa, and the lines are one per order.
    expect(BigInt(inv.taxableValuePaise)).toBe(p.commissionPaise);
    expect(BigInt(inv.cgstPaise + inv.sgstPaise + inv.igstPaise)).toBe(p.commissionTaxPaise);
    const lines = await db.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, inv.id));
    expect(lines.map((l) => l.orderId).sort()).toEqual([a.id, b.id].sort());
    // Same state (MH / MH): CGST + SGST. No per-order commission invoice exists any more.
    expect(inv.taxSplitKind).toBe('intra_state');
    expect(await db.select().from(invoices).where(and(eq(invoices.orderId, a.id), eq(invoices.kind, 'commission_invoice')))).toHaveLength(0);
    // Drawn privately by the outbox.
    const stored = (await db.query.invoices.findFirst({ where: eq(invoices.id, inv.id) }))!;
    expect(stored.pdfKey).toBe(`documents/PLATFORM/${inv.id}.pdf`);
    expect(memoryObjects.has(stored.pdfKey!)).toBe(true);
  });

  it('a retailer in another state is billed IGST', async () => {
    const world = await createMoneyWorld(app);
    await db.update(retailerStores).set({ stateCode: '29', gstin: '29AAFCK1234M1Z1' }).where(eq(retailerStores.id, world.storeId));
    await makeClosedOrder(world);
    const payoutId = await payout(world);
    await complete(world, payoutId);
    await drainJobs();
    const inv = (await commissionInvoice(payoutId))!;
    expect(inv.taxSplitKind).toBe('inter_state');
    expect(inv.cgstPaise + inv.sgstPaise).toBe(0);
    expect(inv.igstPaise).toBeGreaterThan(0);
  });

  it('is idempotent, however often the job runs or an admin issues it', async () => {
    const world = await createMoneyWorld(app);
    await makeClosedOrder(world);
    const payoutId = await payout(world);
    await complete(world, payoutId);
    await drainJobs();
    const first = (await issueCommissionInvoiceForPayout({ payoutId }))!;
    const second = (await issueCommissionInvoiceForPayout({ payoutId }))!;
    expect(first.alreadyExisted).toBe(true);
    expect(second.invoiceId).toBe(first.invoiceId);
    expect(await db.select().from(invoices).where(and(eq(invoices.payoutId, payoutId), eq(invoices.kind, 'commission_invoice')))).toHaveLength(1);
  });

  it('a payout that never completes is never invoiced', async () => {
    const world = await createMoneyWorld(app);
    await makeClosedOrder(world);
    const payoutId = await payout(world);
    await transitionPayout({ payoutId, toStatus: 'processing', actor: actor(world) });
    await transitionPayout({ payoutId, toStatus: 'failed', failureReason: 'bank down', actor: actor(world) });
    await drainJobs();
    expect(await commissionInvoice(payoutId)).toBeUndefined();
    await expect(issueCommissionInvoiceForPayout({ payoutId })).rejects.toThrow(/completed/);
  });
});

describe('a refund after the payout', () => {
  it('is reversed on the commission invoice by credit note, once, and only for what the order no longer owes', async () => {
    const world = await createMoneyWorld(app);
    const order = await makeClosedOrder(world);
    const payoutId = await payout(world);
    await complete(world, payoutId);
    await drainJobs();
    const inv = (await commissionInvoice(payoutId))!;

    const refundId = await refundWholeItem(order.id);
    expect(await rollUpRefundStatus(db, refundId)).toBe('succeeded');
    await drainJobs();

    const notes = await db.select().from(creditNotes).where(eq(creditNotes.parentInvoiceId, inv.id));
    expect(notes).toHaveLength(1);
    const cn = notes[0]!;
    const [claim] = await db.select().from(payoutOrders).where(eq(payoutOrders.orderId, order.id));
    expect(cn.legalEntityId).toBe('PLATFORM');
    expect(cn.creditNoteNumber).toMatch(/^CRN\/\d{4}\/\d{6}$/);
    expect(cn.refundId).toBeNull(); // the consumer's credit note owns the refund link
    // The whole item came back, so the whole commission is reversed: never more than was charged.
    expect(BigInt(cn.subtotalReversedPaise)).toBe(claim!.commissionPaise);
    expect(BigInt(cn.taxReversedPaise)).toBe(claim!.commissionTaxPaise);
    // Replaying the reconciliation (job retry, second roll-up) credits nothing more.
    expect(await db.transaction((tx) => reconcileCommissionCredit(tx, order.id))).toBeNull();
    await rollUpRefundStatus(db, refundId);
    await drainJobs();
    expect(await db.select().from(creditNotes).where(eq(creditNotes.parentInvoiceId, inv.id))).toHaveLength(1);
    const credited = await db.select().from(creditNoteLines).where(eq(creditNoteLines.creditNoteId, cn.id));
    expect(credited).toHaveLength(1);
  });

  it('a refund that landed before the payout completed is credited the moment the invoice exists', async () => {
    const world = await createMoneyWorld(app);
    const order = await makeClosedOrder(world);
    const payoutId = await payout(world); // pending: the order is claimed, the payout not yet wired
    const refundId = await refundWholeItem(order.id);
    await rollUpRefundStatus(db, refundId);
    await drainJobs(); // no invoice yet: the job has nothing to credit and must not fail
    await complete(world, payoutId);
    await drainJobs();
    const inv = (await commissionInvoice(payoutId))!;
    const notes = await db.select().from(creditNotes).where(eq(creditNotes.parentInvoiceId, inv.id));
    expect(notes).toHaveLength(1);
  });

  it('two racing reconciliations credit once', async () => {
    const world = await createMoneyWorld(app);
    const order = await makeClosedOrder(world);
    const payoutId = await payout(world);
    await complete(world, payoutId);
    await drainJobs();
    const inv = (await commissionInvoice(payoutId))!;
    const refundId = await refundWholeItem(order.id);
    await db.update(refunds).set({ status: 'succeeded' }).where(eq(refunds.id, refundId));
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => db.transaction((tx) => reconcileCommissionCredit(tx, order.id))));
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(await db.select().from(creditNotes).where(eq(creditNotes.parentInvoiceId, inv.id))).toHaveLength(1);
  });
});
