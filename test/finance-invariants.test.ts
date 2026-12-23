/**
 * Phase 8: the finance invariant checker.
 *
 * Built around ONE real world (orders placed, delivered, closed, paid out, invoiced, refunded, a counter day,
 * a wallet and loyalty balance, all through the real code paths). Two things are proved:
 *
 *   1. Real flows never trip a check (every count is unchanged by building the world).
 *   2. Each check does catch what it exists for: corrupt exactly one row, the check's count rises by exactly
 *      one; put it back, the count returns. Counts are compared as deltas, so rows other test files left in
 *      the shared database cannot make the assertions flaky.
 *
 * Corruptions run with triggers off (the immutability triggers refuse exactly these edits in production) but
 * with every CHECK constraint still enforced, so each one is a state the database itself would accept.
 */
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import {
  consumerLoyalty,
  financeInvariantRuns,
  itcDecisions,
  invoices,
  notifications,
  orderItems,
  payouts,
  posDaySessions,
  refundDisbursements,
  refundLines,
  refunds,
  creditNotes,
} from '@/db/schema/index.js';
import { INVARIANT_CHECKS, type InvariantCheck } from '@/shared/invariants/checks.js';
import { gatePasses, recordInvariantRun, runFinanceInvariants } from '@/shared/invariants/run.js';
import { issueCreditNoteForRefund } from '@/shared/invoicing/issuance.js';
import { newId } from '@/shared/ids.js';
import { applyLoyaltyDelta } from '@/shared/loyalty/apply-delta.js';
import { applyWalletDelta } from '@/shared/wallet/apply-delta.js';
import { runCycle } from '@/shared/settlement/run-cycle.js';
import { transitionPayout } from '@/shared/settlement/transition-payout.js';
import { istDate } from '@/shared/time/ist.js';
import { auth, body, createMoneyWorld, drainJobs, driveToDelivered, makeClosedOrder, placeOrder, retireOutboxBacklog, type MoneyWorld } from './helpers/money-kit.js';
import { dayClose, makePosWorld, sell } from './helpers/pos-kit.js';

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

type Counts = Record<string, { count: number; legacy: number | null; error: string | null }>;
async function counts(): Promise<Counts> {
  const results = await runFinanceInvariants();
  return Object.fromEntries(results.map((r) => [r.key, { count: r.count, legacy: r.legacyCount, error: r.error }]));
}

/** Run raw SQL with triggers off (superuser test DB). CHECK, NOT NULL, unique and FK-to-existing rows still apply. */
async function raw(...statements: string[]) {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    for (const s of statements) await tx.execute(sql.raw(s));
  });
}

const actor = (w: MoneyWorld) => ({ type: 'admin' as const, id: w.adminId });
const q = (s: string) => `'${s.replace(/'/g, "''")}'`;

type Ids = {
  world: MoneyWorld;
  paidA: string; // closed + paid out
  paidB: string; // closed + paid out + a refund with its credit note
  closedC: string; // closed, unpaid
  deliveredD: string; // delivered, still open
  closedF: string; // closed, unpaid (refund-without-credit-note corruption)
  payoutId: string;
  payoutCompletedAt: Date;
  commissionInvoiceId: string;
  commissionSeller: string;
  taxInvoiceA: string;
  creditNoteId: string;
  posSessionId: string;
  posSaleId: string;
  walletId: string;
  loyaltyId: string;
  billId: string;
  supplierPaymentId: string;
  lineKey: string;
};
let ids: Ids;
let baseline: Counts;
let built: Counts;

beforeAll(async () => {
  baseline = await counts();
  const world = await createMoneyWorld(app);

  const a = await makeClosedOrder(world);
  const b = await makeClosedOrder(world);

  // A refund of one of B's items, with the credit note the outbox would issue for it.
  const [item] = await db.select().from(orderItems).where(eq(orderItems.orderId, b.id)).limit(1);
  const refundId = newId('rfd');
  await db.insert(refunds).values({ id: refundId, orderId: b.id, totalRefundPaise: item!.lineSubtotalPaise, reason: 'test' });
  await db.insert(refundLines).values({ id: newId('rfl'), refundId, orderItemId: item!.id, refundedAmountPaise: item!.lineSubtotalPaise });
  await db.insert(refundDisbursements).values({
    id: newId('rdb'), refundId, destination: 'wallet', amountPaise: item!.lineSubtotalPaise, status: 'succeeded', settledAt: new Date(),
  });
  await db.update(refunds).set({ status: 'succeeded', completedAt: new Date() }).where(eq(refunds.id, refundId));
  const note = await issueCreditNoteForRefund({ refundId, reason: 'test' });

  // One payout over A and B, completed and invoiced by ClosetX.
  const { payoutId } = await runCycle({ storeId: world.storeId, cutoff: new Date(), bankAccountId: world.bankAccountId, actor: actor(world) });
  await transitionPayout({ payoutId, toStatus: 'processing', actor: actor(world) });
  await transitionPayout({
    payoutId, toStatus: 'completed', bankConfirmationRef: 'UTRPHASE8INV01', actor: actor(world),
  });
  await drainJobs();

  const c = await makeClosedOrder(world);
  const f = await makeClosedOrder(world);
  const d = await placeOrder(world);
  await driveToDelivered(world, d.orderId);

  // A counter day with one cash sale, closed with the right count.
  const pos = await makePosWorld(app);
  const sale = await sell(pos);
  expect((await dayClose(pos, sale.payablePaise)).statusCode).toBe(200);
  const [session] = await db.select().from(posDaySessions).where(eq(posDaySessions.storeId, pos.storeId));

  // A supplier's bill, part paid, and a GSTR-2B decision linked to it.
  const books = async (url: string, payload?: object) => {
    const res = await app.inject({ method: 'POST', url: `/api/v1/retailer/finance${url}`, headers: auth(world.retailerToken), ...(payload && { payload }) });
    expect(res.statusCode, res.body).toBe(200);
    return body(res).data;
  };
  const today = istDate(new Date());
  const supplier = await books('/suppliers', { name: 'Invariant Mill' });
  const draft = await books('/purchase-bills', {
    clientKey: newId('inv'), supplierId: supplier.id, supplierBillNo: 'INV-1', billDate: today,
    lines: [{ expenseCategory: 'supplies', description: 'Hangers', qty: 1, unitCostPaise: 500_00 }],
  });
  await books(`/purchase-bills/${draft.id}/post`);
  const paid = await books('/payments', { supplierId: supplier.id, amountPaise: 200_00, method: 'upi', paidDate: today, clientKey: newId('inv') });
  const lineKey = 'invariant-line-key';
  await db.insert(itcDecisions).values({
    storeId: world.storeId, lineKey, linkKind: 'purchase_bill', linkId: draft.id, decidedBy: world.adminId,
  });

  // A wallet and a loyalty balance, moved through the one ledger writer.
  const walletMove = await db.transaction((tx) =>
    applyWalletDelta(tx, { consumerId: world.consumerId, deltaPaise: 5_000, kind: 'top_up', actor: { kind: 'system' }, idempotencyKey: newId('inv') }),
  );
  await db.transaction((tx) =>
    applyLoyaltyDelta(tx, { consumerId: world.consumerId, points: 120, kind: 'bonus', actor: { kind: 'system' }, idempotencyKey: newId('inv') }),
  );

  const payout = (await db.query.payouts.findFirst({ where: eq(payouts.id, payoutId) }))!;
  const commission = (await db.query.invoices.findFirst({
    where: and(eq(invoices.payoutId, payoutId), eq(invoices.kind, 'commission_invoice')),
  }))!;
  const taxA = (await db.query.invoices.findFirst({ where: and(eq(invoices.orderId, a.id), eq(invoices.kind, 'tax_invoice')) }))!;
  ids = {
    billId: draft.id,
    supplierPaymentId: paid.id,
    lineKey,
    world,
    paidA: a.id,
    paidB: b.id,
    closedC: c.id,
    deliveredD: d.orderId,
    closedF: f.id,
    payoutId,
    payoutCompletedAt: payout.completedAt!,
    commissionInvoiceId: commission.id,
    commissionSeller: commission.storeGstinSnap,
    taxInvoiceA: taxA.id,
    creditNoteId: note!.creditNoteId,
    posSessionId: session!.id,
    posSaleId: sale.saleId,
    walletId: walletMove.walletId,
    loyaltyId: (await db.query.consumerLoyalty.findFirst({ where: eq(consumerLoyalty.consumerId, world.consumerId) }))!.id,
  };
  built = await counts();
});

type Case = { key: string; corrupt: () => string[]; restore: () => string[] };
const cases = (): Case[] => [
  {
    key: 'refund_exceeds_paid',
    corrupt: () => [
      `INSERT INTO refunds (id, order_id, total_refund_paise, status, reason) VALUES ('rfd_inv_over', ${q(ids.closedC)}, (SELECT grand_total_paise + 1 FROM orders WHERE id = ${q(ids.closedC)}), 'pending', 'inv')`,
    ],
    restore: () => [`DELETE FROM refunds WHERE id = 'rfd_inv_over'`],
  },
  {
    key: 'refund_legs_mismatch',
    corrupt: () => [
      `INSERT INTO refunds (id, order_id, total_refund_paise, status, reason, completed_at) VALUES ('rfd_inv_legs', ${q(ids.closedC)}, 100, 'succeeded', 'inv', now())`,
    ],
    restore: () => [`DELETE FROM refunds WHERE id = 'rfd_inv_legs'`],
  },
  {
    key: 'delivered_without_invoice',
    corrupt: () => [`UPDATE invoices SET kind = 'supplementary_invoice' WHERE id = ${q(ids.taxInvoiceA)}`],
    restore: () => [`UPDATE invoices SET kind = 'tax_invoice' WHERE id = ${q(ids.taxInvoiceA)}`],
  },
  {
    key: 'refund_without_credit_note',
    corrupt: () => [
      `INSERT INTO refunds (id, order_id, total_refund_paise, status, reason, created_at) VALUES ('rfd_inv_cn', ${q(ids.closedF)}, 100, 'pending', 'inv', now() - interval '2 hours')`,
      `INSERT INTO refund_lines (id, refund_id, order_item_id, refunded_amount_paise) VALUES ('rfl_inv_cn', 'rfd_inv_cn', (SELECT id FROM order_items WHERE order_id = ${q(ids.closedF)} LIMIT 1), 100)`,
    ],
    restore: () => [`DELETE FROM refund_lines WHERE id = 'rfl_inv_cn'`, `DELETE FROM refunds WHERE id = 'rfd_inv_cn'`],
  },
  {
    key: 'credit_note_month',
    corrupt: () => [`UPDATE credit_notes SET issued_at = issued_at - interval '40 days' WHERE id = ${q(ids.creditNoteId)}`],
    restore: () => [`UPDATE credit_notes SET issued_at = issued_at + interval '40 days' WHERE id = ${q(ids.creditNoteId)}`],
  },
  {
    key: 'document_numbers',
    corrupt: () => [`UPDATE invoices SET invoice_number = 'INV/2627/999999' WHERE id = ${q(ids.taxInvoiceA)}`],
    restore: () => [], // restored from the saved value below
  },
  {
    key: 'document_sequence_gaps',
    corrupt: () => [`UPDATE invoices SET sequence_no = sequence_no + 500 WHERE id = ${q(ids.taxInvoiceA)}`],
    restore: () => [`UPDATE invoices SET sequence_no = sequence_no - 500 WHERE id = ${q(ids.taxInvoiceA)}`],
  },
  {
    key: 'document_lines',
    corrupt: () => [
      `UPDATE invoice_lines SET cgst_paise = cgst_paise + 1, line_total_paise = line_total_paise + 1 WHERE id = (SELECT id FROM invoice_lines WHERE invoice_id = ${q(ids.taxInvoiceA)} ORDER BY line_no LIMIT 1)`,
    ],
    restore: () => [
      `UPDATE invoice_lines SET cgst_paise = cgst_paise - 1, line_total_paise = line_total_paise - 1 WHERE id = (SELECT id FROM invoice_lines WHERE invoice_id = ${q(ids.taxInvoiceA)} ORDER BY line_no LIMIT 1)`,
    ],
  },
  {
    key: 'closed_not_paid',
    corrupt: () => [`UPDATE orders SET closed_at = now() - interval '40 days' WHERE id = ${q(ids.closedC)}`],
    restore: () => [`UPDATE orders SET closed_at = now() WHERE id = ${q(ids.closedC)}`],
  },
  {
    key: 'delivered_not_closing',
    corrupt: () => [`UPDATE orders SET delivered_at = now() - interval '30 days' WHERE id = ${q(ids.deliveredD)}`],
    restore: () => [`UPDATE orders SET delivered_at = now() WHERE id = ${q(ids.deliveredD)}`],
  },
  {
    key: 'payout_components',
    corrupt: () => [`UPDATE payouts SET gross_paise = gross_paise + 1, net_paise = net_paise + 1 WHERE id = ${q(ids.payoutId)}`],
    restore: () => [`UPDATE payouts SET gross_paise = gross_paise - 1, net_paise = net_paise - 1 WHERE id = ${q(ids.payoutId)}`],
  },
  {
    key: 'payout_bank_statement',
    corrupt: () => [`UPDATE payouts SET completed_at = now() - interval '10 days' WHERE id = ${q(ids.payoutId)}`],
    restore: () => [`UPDATE payouts SET completed_at = ${q(ids.payoutCompletedAt.toISOString())} WHERE id = ${q(ids.payoutId)}`],
  },
  {
    key: 'payout_tcs_snapshot',
    corrupt: () => [`UPDATE payout_orders SET tcs_rate_bp_snap = tcs_rate_bp_snap + 1 WHERE order_id = ${q(ids.paidA)}`],
    restore: () => [`UPDATE payout_orders SET tcs_rate_bp_snap = tcs_rate_bp_snap - 1 WHERE order_id = ${q(ids.paidA)}`],
  },
  {
    key: 'stock_ledger',
    // A ledger row altered after the fact: the stock it explains no longer adds up.
    corrupt: () => [`UPDATE inventory_adjustments SET delta = delta + 1 WHERE id = (SELECT id FROM inventory_adjustments WHERE by_db ORDER BY id LIMIT 1)`],
    restore: () => [`UPDATE inventory_adjustments SET delta = delta - 1 WHERE id = (SELECT id FROM inventory_adjustments WHERE by_db ORDER BY id LIMIT 1)`],
  },
  {
    key: 'statement_balance',
    // A payout wired for less than its orders explain: the balance no longer matches what would be paid.
    corrupt: () => [`UPDATE payouts SET status = 'superseded' WHERE id = ${q(ids.payoutId)}`],
    restore: () => [`UPDATE payouts SET status = 'completed' WHERE id = ${q(ids.payoutId)}`],
  },
  {
    key: 'commission_invoices',
    // The expected side moves: the payout line now says one paisa more commission than was invoiced.
    corrupt: () => [`UPDATE payout_orders SET commission_paise = commission_paise + 1, net_paise = net_paise - 1 WHERE order_id = ${q(ids.paidA)}`],
    restore: () => [`UPDATE payout_orders SET commission_paise = commission_paise - 1, net_paise = net_paise + 1 WHERE order_id = ${q(ids.paidA)}`],
  },
  {
    key: 'commission_gstin',
    corrupt: () => [`UPDATE invoices SET store_gstin_snap = 'PLATFORM-GSTIN' WHERE id = ${q(ids.commissionInvoiceId)}`],
    restore: () => [`UPDATE invoices SET store_gstin_snap = ${q(ids.commissionSeller)} WHERE id = ${q(ids.commissionInvoiceId)}`],
  },
  {
    key: 'pos_day_cash',
    corrupt: () => [`UPDATE pos_day_sessions SET expected_cash_paise = expected_cash_paise + 100 WHERE id = ${q(ids.posSessionId)}`],
    restore: () => [`UPDATE pos_day_sessions SET expected_cash_paise = expected_cash_paise - 100 WHERE id = ${q(ids.posSessionId)}`],
  },
  {
    key: 'pos_sale_tender',
    corrupt: () => [`UPDATE pos_sales SET payable_paise = payable_paise + 1, tendered_paise = tendered_paise + 1 WHERE id = ${q(ids.posSaleId)}`],
    restore: () => [`UPDATE pos_sales SET payable_paise = payable_paise - 1, tendered_paise = tendered_paise - 1 WHERE id = ${q(ids.posSaleId)}`],
  },
  {
    key: 'wallet_ledger',
    corrupt: () => [`UPDATE consumer_wallets SET balance_paise = balance_paise + 1 WHERE id = ${q(ids.walletId)}`],
    restore: () => [`UPDATE consumer_wallets SET balance_paise = balance_paise - 1 WHERE id = ${q(ids.walletId)}`],
  },
  {
    key: 'loyalty_ledger',
    corrupt: () => [`UPDATE consumer_loyalty SET balance_points = balance_points + 1 WHERE id = ${q(ids.loyaltyId)}`],
    restore: () => [`UPDATE consumer_loyalty SET balance_points = balance_points - 1 WHERE id = ${q(ids.loyaltyId)}`],
  },
  {
    key: 'bill_overpaid',
    corrupt: () => [`UPDATE supplier_payment_allocations SET amount_paise = amount_paise + 40000 WHERE payment_id = ${q(ids.supplierPaymentId)}`],
    restore: () => [`UPDATE supplier_payment_allocations SET amount_paise = amount_paise - 40000 WHERE payment_id = ${q(ids.supplierPaymentId)}`],
  },
  {
    key: 'payment_overallocated',
    corrupt: () => [`UPDATE supplier_payments SET amount_paise = amount_paise - 1 WHERE id = ${q(ids.supplierPaymentId)}`],
    restore: () => [`UPDATE supplier_payments SET amount_paise = amount_paise + 1 WHERE id = ${q(ids.supplierPaymentId)}`],
  },
  {
    key: 'itc_link_dangling',
    corrupt: () => [`UPDATE itc_decisions SET link_id = 'gone' WHERE line_key = ${q(ids.lineKey)}`],
    restore: () => [`UPDATE itc_decisions SET link_id = ${q(ids.billId)} WHERE line_key = ${q(ids.lineKey)}`],
  },
  {
    key: 'composition_online',
    corrupt: () => [`UPDATE retailer_stores SET gst_scheme = 'composition' WHERE id = ${q(ids.world.storeId)}`],
    restore: () => [`UPDATE retailer_stores SET gst_scheme = 'regular' WHERE id = ${q(ids.world.storeId)}`],
  },
];

describe('the checks', () => {
  it('every check has a case below, and every case names a check', () => {
    expect(cases().map((c) => c.key).sort()).toEqual(INVARIANT_CHECKS.map((c) => c.key).sort());
    expect(new Set(INVARIANT_CHECKS.map((c) => c.key)).size).toBe(INVARIANT_CHECKS.length);
  });

  it('real flows trip nothing: building the whole world leaves every count where it was', () => {
    for (const c of INVARIANT_CHECKS) {
      expect(built[c.key]?.error, `${c.key} could not run`).toBeNull();
      expect(built[c.key]?.count, `${c.key} counted rows its own flows created`).toBe(baseline[c.key]?.count);
    }
  });

  it.each(INVARIANT_CHECKS.map((c) => c.key))('%s: one corrupted row raises its count by one, and putting it back restores it', async (key) => {
    const c = cases().find((x) => x.key === key)!;
    const before = (await counts())[key]!;
    let saved: string | null = null;
    if (key === 'document_numbers') {
      saved = (await db.query.invoices.findFirst({ where: eq(invoices.id, ids.taxInvoiceA) }))!.invoiceNumber;
    }
    await raw(...c.corrupt());
    try {
      const during = (await counts())[key]!;
      expect(during.error).toBeNull();
      expect(during.count, `${key} did not notice`).toBe(before.count + 1);
    } finally {
      await raw(...(saved ? [`UPDATE invoices SET invoice_number = ${q(saved)} WHERE id = ${q(ids.taxInvoiceA)}`] : c.restore()));
    }
    const after = (await counts())[key]!;
    expect(after.count).toBe(before.count);
  });

  it('a row older than the rule is counted as legacy and never gated', async () => {
    const before = (await counts())['payout_components']!;
    // A version-1 payout (built by the old selector) whose columns do not add up: out of the rule's scope.
    await raw(`UPDATE payouts SET calc_version = 1, gross_paise = gross_paise + 1 WHERE id = ${q(ids.payoutId)}`);
    try {
      const during = (await counts())['payout_components']!;
      expect(during.count).toBe(before.count);
      expect(during.legacy).toBe((before.legacy ?? 0) + 1);
    } finally {
      await raw(`UPDATE payouts SET calc_version = 2, gross_paise = gross_paise - 1 WHERE id = ${q(ids.payoutId)}`);
    }
    expect((await counts())['payout_components']!.legacy).toBe(before.legacy);
  });

  it('closed_not_paid reports orders closed before the cut-over as legacy (the owed list), not as violations', async () => {
    const before = (await counts())['closed_not_paid']!;
    await raw(
      `UPDATE orders SET delivered_at = '1999-01-01T00:00:00Z', closed_at = '1999-01-02T00:00:00Z' WHERE id = ${q(ids.closedF)}`,
    );
    try {
      const during = (await counts())['closed_not_paid']!;
      expect(during.count).toBe(before.count);
      expect(during.legacy).toBe((before.legacy ?? 0) + 1);
    } finally {
      await raw(`UPDATE orders SET delivered_at = now() - interval '10 days', closed_at = now() WHERE id = ${q(ids.closedF)}`);
    }
  });
});

describe('the runner', () => {
  const failing: InvariantCheck = {
    key: 'always_fails',
    title: 'Always fails',
    rule: 'A check that cannot run has not proven zero.',
    run: async () => {
      throw new Error('relation "nope" does not exist');
    },
  };
  const withFailingCheck = async <T>(fn: () => Promise<T>): Promise<T> => {
    (INVARIANT_CHECKS as InvariantCheck[]).push(failing);
    try {
      return await fn();
    } finally {
      (INVARIANT_CHECKS as InvariantCheck[]).pop();
    }
  };

  it('a check that throws is recorded as errored, does not stop the others, and fails the gate', async () => {
    const run = await withFailingCheck(() => recordInvariantRun({ trigger: 'gate', alert: false }));
    const bad = run.results.find((r) => r.key === 'always_fails')!;
    expect(bad.error).toContain('does not exist');
    expect(run.results.length).toBe(INVARIANT_CHECKS.length + 1);
    expect(run.erroredChecks).toBe(1);
    expect(gatePasses(run)).toBe(false);
    const stored = await db.query.financeInvariantRuns.findFirst({ where: eq(financeInvariantRuns.id, run.id) });
    expect(stored?.trigger).toBe('gate');
    expect(stored?.results).toHaveLength(INVARIANT_CHECKS.length + 1);
  });

  it('a run with no violations and no errors passes the gate', () => {
    expect(gatePasses({ gatedViolations: 0, erroredChecks: 0 })).toBe(true);
    expect(gatePasses({ gatedViolations: 1, erroredChecks: 0 })).toBe(false);
    expect(gatePasses({ gatedViolations: 0, erroredChecks: 1 })).toBe(false);
  });

  it('tells admins when a check gets worse, and stays quiet while it merely stays bad', async () => {
    const TITLE = 'Finance health: a money check found a problem';
    const alerts = async () =>
      (await db.select().from(notifications).where(and(eq(notifications.title, TITLE), eq(notifications.recipientId, ids.world.adminId)))).length;
    await recordInvariantRun({ trigger: 'schedule', alert: true }); // settle the previous-run baseline
    const start = await alerts();

    await raw(`UPDATE consumer_wallets SET balance_paise = balance_paise + 1 WHERE id = ${q(ids.walletId)}`);
    try {
      await recordInvariantRun({ trigger: 'schedule', alert: true });
      expect(await alerts()).toBe(start + 1);
      await recordInvariantRun({ trigger: 'schedule', alert: true }); // same problem, no worse
      expect(await alerts()).toBe(start + 1);
    } finally {
      await raw(`UPDATE consumer_wallets SET balance_paise = balance_paise - 1 WHERE id = ${q(ids.walletId)}`);
    }
    await recordInvariantRun({ trigger: 'schedule', alert: true }); // fixed: nothing to say
    expect(await alerts()).toBe(start + 1);
  });

  it('a manual run and the latest result are available to an admin, and to nobody else', async () => {
    const { app: a, adminToken } = ids.world;
    expect((await a.inject({ method: 'GET', url: '/api/v1/admin/finance-health' })).statusCode).toBe(401);
    const run = await a.inject({ method: 'POST', url: '/api/v1/admin/finance-health/run', headers: auth(adminToken) });
    expect(run.statusCode, run.body).toBe(200);
    expect(body(run).data.results).toHaveLength(INVARIANT_CHECKS.length);
    const overview = await a.inject({ method: 'GET', url: '/api/v1/admin/finance-health', headers: auth(adminToken) });
    expect(overview.statusCode).toBe(200);
    expect(body(overview).data.checks).toHaveLength(INVARIANT_CHECKS.length);
    expect(body(overview).data.latest.trigger).toBe('manual');
    expect(body(overview).data.trend.length).toBeGreaterThan(0);
  });
});

