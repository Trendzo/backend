/**
 * Reconciliation v2 (PAY-F10): one reconciler for an admin's file and the gateway's API, matching a
 * capture by its BASE ref (a group checkout is several rows under `pay_x`, `pay_x#1`, …), never
 * expecting money that has no gateway payment, comparing currency, covering refunds and chargebacks,
 * and running as one transaction.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import {
  auditLog,
  orders,
  paymentReconDiscrepancies,
  paymentSettlementEntries,
  paymentSettlements,
  payments,
  refundDisbursements,
  refunds,
} from '@/db/schema/index.js';
import { cancelOrder } from '@/shared/orders/cancel.js';
import type { SettlementEntry } from '@/shared/payments/gateway.js';
import { reconcileSettlement } from '@/shared/payments/reconcile.js';
import { istDayWindow, reconcileGatewayWindow, reconcileRecentDays } from '@/shared/payments/reconcile-window.js';
import { createSettlement } from '@/shared/payments/settlement-entries.js';
import { settleGatewayCapture } from '@/shared/payments/settle-gateway.js';
import {
  auth,
  createMoneyWorld,
  data,
  drainJobs,
  driveToDelivered,
  placeOrder,
  raceAll,
  retireOutboxBacklog,
} from './helpers/money-kit.js';
import { testGateway } from './support/test-gateway.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
beforeEach(retireOutboxBacklog);
afterAll(async () => {
  await app.close();
  await pool.end();
});

const hourAround = () => ({ from: new Date(Date.now() - 3_600_000), to: new Date(Date.now() + 3_600_000) });

async function reconcile(entries: SettlementEntry[], source: 'upload' | 'api' = 'upload') {
  const w = hourAround();
  const { id } = await db.transaction((tx) =>
    createSettlement(tx, {
      gatewayName: 'mock',
      cycleStart: w.from,
      cycleEnd: w.to,
      fileRef: 'test',
      uploadedBy: 'admin_test',
      source,
      entries,
    }),
  );
  const summary = await reconcileSettlement(db, id);
  return { id, summary };
}

const entry = (gatewayRef: string, amountPaise: number, extra: Partial<SettlementEntry> = {}): SettlementEntry => ({
  gatewayRef,
  amountPaise,
  currency: 'INR',
  txAt: new Date(),
  ...extra,
});

const discrepanciesFor = async (settlementId: string, ref: string) =>
  (await db.select().from(paymentReconDiscrepancies).where(eq(paymentReconDiscrepancies.settlementId, settlementId))).filter(
    (d) => (d.details as { gatewayRef?: string; disputeId?: string }).gatewayRef === ref || (d.details as { disputeId?: string }).disputeId === ref,
  );

const entryFor = async (settlementId: string, ref: string) =>
  (await db.query.paymentSettlementEntries.findFirst({
    where: and(eq(paymentSettlementEntries.settlementId, settlementId), eq(paymentSettlementEntries.gatewayRef, ref)),
  }))!;

/** A paid UPI order. */
async function paidOrder() {
  const world = await createMoneyWorld(app);
  const { orderId } = await placeOrder(world, {});
  const pay = (await db.query.payments.findFirst({ where: eq(payments.orderId, orderId) }))!;
  return { world, orderId, pay, ref: pay.gatewayRef! };
}

/** Two unpaid orders on ONE gateway order, as a multi-store cart makes. */
async function groupCheckout() {
  const world = await createMoneyWorld(app);
  const a = await placeOrder(world, { awaitingPayment: true });
  const b = await placeOrder(world, { awaitingPayment: true });
  const payA = (await db.query.payments.findFirst({ where: eq(payments.orderId, a.orderId) }))!;
  const payB = (await db.query.payments.findFirst({ where: eq(payments.orderId, b.orderId) }))!;
  await db.update(payments).set({ gatewayOrderId: payA.gatewayOrderId }).where(eq(payments.id, payB.id));
  const total = payA.amountPaise + payB.amountPaise;
  testGateway.orders.set(payA.gatewayOrderId!, { id: payA.gatewayOrderId!, amountPaise: total, currency: 'INR' });
  return { a, b, total, gatewayOrderId: payA.gatewayOrderId! };
}

describe('payments', () => {
  it('a plain capture matches', async () => {
    const { pay, ref } = await paidOrder();
    const { id } = await reconcile([entry(ref, pay.amountPaise)]);
    expect((await entryFor(id, ref)).matchStatus).toBe('matched');
    expect(await discrepanciesFor(id, ref)).toEqual([]);
  });

  it('a GROUP capture (pay_x, pay_x#1) matches the single line the gateway lists, summed', async () => {
    const g = await groupCheckout();
    const payment = testGateway.capture({ gatewayOrderId: g.gatewayOrderId, amountPaise: g.total });
    await settleGatewayCapture(db, { gatewayOrderId: g.gatewayOrderId, payment });
    const rows = await db.select().from(payments).where(inArray(payments.orderId, [g.a.orderId, g.b.orderId]));
    expect(rows.map((r) => r.gatewayRef).sort()).toEqual([payment.id, `${payment.id}#1`].sort());

    const { id } = await reconcile([entry(payment.id, g.total)]);

    expect((await entryFor(id, payment.id)).matchStatus).toBe('matched');
    expect(await discrepanciesFor(id, payment.id)).toEqual([]);
  });

  it('a group capture whose child we orphaned and refunded still reconciles: the money WAS captured', async () => {
    const g = await groupCheckout();
    await db.update(orders).set({ status: 'cancelled' }).where(eq(orders.id, g.b.orderId));
    const payment = testGateway.capture({ gatewayOrderId: g.gatewayOrderId, amountPaise: g.total });
    await settleGatewayCapture(db, { gatewayOrderId: g.gatewayOrderId, payment });

    const { id } = await reconcile([entry(payment.id, g.total)]);

    expect((await entryFor(id, payment.id)).matchStatus).toBe('matched');
  });

  it('reports a real amount difference with both sides', async () => {
    const { pay, ref } = await paidOrder();
    const { id } = await reconcile([entry(ref, pay.amountPaise + 500)]);
    expect((await entryFor(id, ref)).matchStatus).toBe('amount_mismatch');
    const [d] = await discrepanciesFor(id, ref);
    expect(d).toMatchObject({ kind: 'amount_mismatch', details: { capturedPaise: pay.amountPaise, settledPaise: pay.amountPaise + 500, deltaPaise: 500 } });
  });

  it('a line in a foreign currency is a currency mismatch, not a silent match on the number', async () => {
    const { pay, ref } = await paidOrder();
    const { id } = await reconcile([entry(ref, pay.amountPaise, { currency: 'USD' })]);
    expect((await entryFor(id, ref)).matchStatus).toBe('currency_mismatch');
    expect((await discrepanciesFor(id, ref))[0]!.kind).toBe('currency_mismatch');
  });

  it('a line we have no record of is missing_in_capture', async () => {
    const { id } = await reconcile([entry('pay_nobody_has_this', 1_000)]);
    expect((await entryFor(id, 'pay_nobody_has_this')).matchStatus).toBe('missing_in_capture');
  });

  it('a capture of ours the gateway never listed is missing_in_settlement', async () => {
    const { ref } = await paidOrder();
    const { id } = await reconcile([entry('pay_something_else', 100)]);
    expect((await discrepanciesFor(id, ref))[0]).toMatchObject({ kind: 'missing_in_settlement' });
  });

  it('a capture listed by an earlier window is not "missing" from the next one (the IST-midnight straddle)', async () => {
    // Captured at 23:59 (the API's day N lists it) but settled by us at 00:01 (day N+1's window).
    const { pay, ref } = await paidOrder();
    const first = await reconcile([entry(ref, pay.amountPaise)], 'api');
    expect((await entryFor(first.id, ref)).matchStatus).toBe('matched');

    const next = await reconcile([entry('pay_listed_in_the_next_window', 100)], 'api');
    expect(await discrepanciesFor(next.id, ref), 'no false alarm for a capture already reconciled').toEqual([]);
  });

  it('cash at the door, the counter and the wallet are NEVER expected from the gateway', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, { paymentMethod: 'cod' });
    await driveToDelivered(world, orderId);
    const cod = (await db.query.payments.findFirst({ where: eq(payments.orderId, orderId) }))!;
    expect(cod.status).toBe('succeeded');
    expect(cod.gatewayRef).toMatch(/^COD-/);

    const { id } = await reconcile([entry('pay_something_else', 100)]);

    const flagged = (await db.select().from(paymentReconDiscrepancies).where(eq(paymentReconDiscrepancies.settlementId, id))).filter(
      (d) => /^(COD-|COUNTER-|WALLET-|CASH-)/.test((d.details as { gatewayRef?: string }).gatewayRef ?? ''),
    );
    expect(flagged).toEqual([]);
  });
});

describe('refunds and chargebacks', () => {
  async function refundedOrder() {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    await cancelOrder(db, { orderId, actorType: 'consumer', actorId: world.consumerId, reason: 'test' });
    await drainJobs();
    const refund = (await db.query.refunds.findFirst({ where: eq(refunds.orderId, orderId) }))!;
    const leg = (await db.query.refundDisbursements.findFirst({
      where: and(eq(refundDisbursements.refundId, refund.id), eq(refundDisbursements.destination, 'original_tender')),
    }))!;
    expect(leg.status).toBe('succeeded');
    return { orderId, leg, ref: leg.gatewayRef! };
  }

  it('a refund line matches the refund leg that carries its id', async () => {
    const { leg, ref } = await refundedOrder();
    const { id } = await reconcile([entry(ref, leg.amountPaise, { kind: 'refund' })]);
    expect((await entryFor(id, ref)).matchStatus).toBe('matched');
  });

  it('flags a refund amount the gateway and we disagree on, and one we never made', async () => {
    const { leg, ref } = await refundedOrder();
    const { id } = await reconcile([
      entry(ref, leg.amountPaise - 1, { kind: 'refund' }),
      entry('rfnd_ghost', 500, { kind: 'refund' }),
    ]);
    expect((await entryFor(id, ref)).matchStatus).toBe('amount_mismatch');
    expect((await entryFor(id, 'rfnd_ghost')).matchStatus).toBe('missing_in_capture');
  });

  it('a refund of ours the API never listed is missing_in_settlement — only from a source that lists refunds', async () => {
    const { ref } = await refundedOrder();
    const viaApi = await reconcile([entry('pay_unrelated', 1)], 'api');
    expect((await discrepanciesFor(viaApi.id, ref))[0]).toMatchObject({ kind: 'missing_in_settlement' });

    // A payments-only FILE says nothing about refunds, so it must not report every refund as missing.
    const viaFile = await reconcile([entry('pay_unrelated', 1)], 'upload');
    expect(await discrepanciesFor(viaFile.id, ref)).toEqual([]);
  });

  it('a chargeback always surfaces, naming the order that was disputed', async () => {
    const { orderId, ref } = await paidOrder();
    const { id } = await reconcile([entry('disp_1', 5_000, { kind: 'chargeback', raw: { paymentId: ref } })]);
    expect((await entryFor(id, 'disp_1')).matchStatus).toBe('chargeback');
    const [d] = await discrepanciesFor(id, 'disp_1');
    expect(d).toMatchObject({ kind: 'chargeback' });
    expect((d!.details as { orderIds: string[] }).orderIds).toContain(orderId);
  });
});

describe('one transaction, safe to repeat', () => {
  it('re-running replaces open discrepancies, keeps resolved ones, and concurrent runs do not duplicate', async () => {
    const { id } = await reconcile([entry('pay_ghost_1', 100), entry('pay_ghost_2', 200)]);
    const count = async () =>
      (await db.select().from(paymentReconDiscrepancies).where(and(eq(paymentReconDiscrepancies.settlementId, id), eq(paymentReconDiscrepancies.kind, 'missing_in_capture')))).length;
    expect(await count()).toBe(2);

    const r = await raceAll(5, () => reconcileSettlement(db, id));
    expect(r.rejected).toEqual([]);
    expect(await count()).toBe(2);

    // A resolved discrepancy is history: a re-run does not erase it or reopen it.
    const [one] = await db.select().from(paymentReconDiscrepancies).where(eq(paymentReconDiscrepancies.settlementId, id));
    await db.update(paymentReconDiscrepancies).set({ resolvedAt: new Date(), resolvedNote: 'ok' }).where(eq(paymentReconDiscrepancies.id, one!.id));
    await reconcileSettlement(db, id);
    const after = await db.select().from(paymentReconDiscrepancies).where(eq(paymentReconDiscrepancies.id, one!.id));
    expect(after).toHaveLength(1);
    expect(after[0]!.resolvedNote).toBe('ok');
  });
});

describe('the scheduled API reconciliation', () => {
  it('ist day windows are calendar days in India', () => {
    // 20:00Z on the 21st is 01:30 IST on the 22nd; yesterday in India is the 21st.
    const w = istDayWindow(new Date('2026-12-21T20:00:00Z'), 1);
    expect(w.from.toISOString()).toBe('2026-12-20T18:30:00.000Z');
    expect(w.to.toISOString()).toBe('2026-12-21T18:30:00.000Z');
  });

  it('fetches from the gateway, reconciles through the same code path, and is idempotent per window', async () => {
    const { ref } = await paidOrder();
    const window = hourAround();
    // Isolate this window from every other test's captures: nothing else may sit in it.
    window.from = new Date(Date.now() - 2_000);
    window.to = new Date(Date.now() + 60_000);

    const first = await reconcileGatewayWindow(db, window);
    expect(first.created).toBe(true);
    const settlement = (await db.query.paymentSettlements.findFirst({ where: eq(paymentSettlements.id, first.settlementId) }))!;
    expect(settlement.source).toBe('api');
    const listed = await db.query.paymentSettlementEntries.findFirst({
      where: and(eq(paymentSettlementEntries.settlementId, first.settlementId), eq(paymentSettlementEntries.gatewayRef, ref)),
    });
    expect(listed?.matchStatus).toBe('matched');

    const again = await reconcileGatewayWindow(db, window);
    expect(again).toEqual({ settlementId: first.settlementId, created: false });
    const raced = await raceAll(4, () => reconcileGatewayWindow(db, window));
    expect(raced.rejected).toEqual([]);
    const rows = await db.select().from(paymentSettlements).where(and(eq(paymentSettlements.source, 'api'), eq(paymentSettlements.cycleStart, window.from)));
    expect(rows).toHaveLength(1);
  });

  it('an unreachable gateway fails the day without a half-written settlement; the next tick retries', async () => {
    const now = new Date('2031-01-05T10:00:00Z'); // a window no other test touches
    const w = istDayWindow(now, 1);
    const real = testGateway.fetchSettlementEntries.bind(testGateway);
    testGateway.fetchSettlementEntries = async () => {
      throw new Error('gateway down');
    };
    try {
      const r = await reconcileRecentDays(db, { now, days: 1 });
      expect(r.failed).toBe(1);
      expect(await db.select().from(paymentSettlements).where(eq(paymentSettlements.cycleStart, w.from))).toHaveLength(0);
    } finally {
      testGateway.fetchSettlementEntries = real;
    }
    const retry = await reconcileRecentDays(db, { now, days: 1 });
    expect(retry.created).toBe(1);
  });
});

describe('admin upload route', () => {
  it('writes the settlement, its reconciliation and the audit row together', async () => {
    const world = await createMoneyWorld(app);
    const { pay, ref } = await paidOrder();
    const now = new Date();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/payment-reconciliation/upload',
      headers: auth(world.adminToken),
      payload: {
        gatewayName: 'mock',
        cycleStart: new Date(now.getTime() - 3_600_000).toISOString(),
        cycleEnd: new Date(now.getTime() + 3_600_000).toISOString(),
        payload: `gateway_ref,amount_paise,tx_at,currency\n${ref},${pay.amountPaise},${now.toISOString()},INR\n`,
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    const settlementId = data(res).id as string;
    expect((await entryFor(settlementId, ref)).matchStatus).toBe('matched');
    const audit = await db.query.auditLog.findFirst({
      where: and(eq(auditLog.action, 'payment.settlement_uploaded'), eq(auditLog.resourceId, settlementId)),
    });
    expect(audit?.actorId).toBe(world.adminId);
  });

  it('a malformed file is a 400 and leaves nothing behind', async () => {
    const world = await createMoneyWorld(app);
    const before = (await db.select().from(paymentSettlements)).length;
    const now = new Date();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/payment-reconciliation/upload',
      headers: auth(world.adminToken),
      payload: {
        gatewayName: 'mock',
        cycleStart: new Date(now.getTime() - 1000).toISOString(),
        cycleEnd: now.toISOString(),
        payload: 'not,a,settlement\n1,2,3\n',
      },
    });
    expect(res.statusCode).toBe(400);
    expect((await db.select().from(paymentSettlements)).length).toBe(before);
  });
});
