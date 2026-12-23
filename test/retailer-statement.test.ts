/**
 * The netted seller statement: its balance is always what a payout run would pay plus what is on its way,
 * through holds, a shortfall carried forward, a return after payment and a voided payout.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { eq } from 'drizzle-orm';
import { billingStatements, payoutAdjustments, payoutHolds, postPayoutRecoveries } from '@/db/schema/index.js';
import { newId } from '@/shared/ids.js';
import { buildRetailerStatement, reconcileBalance } from '@/shared/settlement/retailer-statement.js';
import { runCycle } from '@/shared/settlement/run-cycle.js';
import { runMonthlyClose } from '@/shared/settlement/statement.js';
import { retryPayout, transitionPayout } from '@/shared/settlement/transition-payout.js';
import { backdateStore, createMoneyWorld, makeClosedOrder, retireOutboxBacklog, type MoneyWorld } from './helpers/money-kit.js';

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

const actor = (world: MoneyWorld) => ({ type: 'admin' as const, id: world.adminId });
const pay = async (world: MoneyWorld) => {
  await new Promise((r) => setTimeout(r, 5));
  return runCycle({ storeId: world.storeId, cutoff: new Date(), bankAccountId: world.bankAccountId, actor: actor(world) });
};
const period = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 7);

async function expectBalanced(world: MoneyWorld) {
  const check = await reconcileBalance(db, world.storeId);
  expect(check.differencePaise).toBe(0);
  const statement = await buildRetailerStatement(db, { storeId: world.storeId, period: period() });
  expect(statement.openingPaise + statement.correctionPaise + statement.lines.reduce((a, l) => a + l.amountPaise, 0)).toBe(statement.closingPaise);
  expect(statement.closingPaise).toBe(check.balancePaise);
  return { check, statement };
}

const completeAll = async (world: MoneyWorld, payoutId: string) => {
  await transitionPayout({ payoutId, toStatus: 'processing', actor: actor(world) });
  await transitionPayout({ payoutId, toStatus: 'completed', actor: actor(world), bankConfirmationRef: `UTR${Date.now()}00`.slice(0, 18) });
};

describe('seller statement', () => {
  it('nets to zero from sale to bank receipt', async () => {
    const world = await createMoneyWorld(app);
    await makeClosedOrder(world);
    const before = await expectBalanced(world);
    expect(before.statement.closingPaise).toBeGreaterThan(0);

    const run = await pay(world);
    const pending = await expectBalanced(world);
    expect(pending.check.notReceivedPaise).toBe(before.statement.closingPaise);

    await completeAll(world, run.payoutId);
    const done = await expectBalanced(world);
    expect(done.statement.closingPaise).toBe(0);
    expect(done.statement.lines.map((l) => l.kind).sort()).toEqual(['order', 'payout']);
  });

  it('stays balanced with a hold, a shortfall carried forward, a failed payout and a recovery', async () => {
    const world = await createMoneyWorld(app);
    const first = await makeClosedOrder(world);
    await db.insert(payoutHolds).values({
      id: newId('hld'), storeId: world.storeId, disputeId: 'disp_1', amountPaise: 5_000n, reason: 'dispute', status: 'active',
    });
    await db.insert(payoutAdjustments).values({
      id: newId('adj'), storeId: world.storeId, direction: 'debit', kind: 'manual', amountPaise: 10_000_000n, reason: 'large debit',
    });
    await expectBalanced(world);

    await pay(world); // the debit swallows the sale: nothing wired, the rest carried forward
    const short = await expectBalanced(world);
    expect(short.statement.closingPaise).toBeLessThan(0);

    await db.insert(payoutAdjustments).values({
      id: newId('adj'), storeId: world.storeId, direction: 'credit', kind: 'manual', amountPaise: 20_000_000n, reason: 'reversal',
    });
    const run = await pay(world);
    await transitionPayout({ payoutId: run.payoutId, toStatus: 'processing', actor: actor(world) });
    await transitionPayout({ payoutId: run.payoutId, toStatus: 'failed', actor: actor(world), failureReason: 'bank' });
    await expectBalanced(world);
    const retried = await retryPayout({ payoutId: run.payoutId, actor: actor(world) });
    await completeAll(world, retried.newPayoutId);

    const [refund] = await db.execute<{ id: string }>(
      // A recovery row needs a refund; a minimal succeeded one is enough for the ledger.
      (await import('drizzle-orm')).sql`INSERT INTO refunds (id, order_id, status, total_refund_paise, reason)
        VALUES (${newId('rfd')}, ${first.id}, 'succeeded', 100, 'test') RETURNING id`,
    ).then((r) => r.rows);
    await db.insert(postPayoutRecoveries).values({
      id: newId('prc'), refundId: refund!.id, orderId: first.id, storeId: world.storeId,
      refundedPaise: 100, plannedDebitPaise: 100, scheduledFor: new Date(),
    });
    const after = await expectBalanced(world);
    expect(after.statement.closingPaise).toBe(-100);
  });
});

describe('seller statement over HTTP', () => {
  it('closes the month, serves the snapshot and a private PDF, and states TCS and TDS', async () => {
    const world = await createMoneyWorld(app);
    await makeClosedOrder(world);
    const actorToken = { kind: 'admin' as const, sub: world.adminId };
    await expect(runMonthlyClose({ period: period(), actor: actorToken })).rejects.toThrow(/has not ended/);
    await backdateStore(world.storeId, 40);
    const closed = new Date(Date.now() - 40 * 86_400_000 + 5.5 * 3_600_000).toISOString().slice(0, 7);
    await runMonthlyClose({ period: closed, actor: actorToken });
    const get = async (url: string) => {
      const res = await app.inject({ method: 'GET', url: `/api/v1/retailer${url}`, headers: { authorization: `Bearer ${world.retailerToken}` } });
      expect(res.statusCode, res.body).toBe(200);
      return JSON.parse(res.body).data;
    };

    const [listed] = await get('/statements');
    expect(listed.period).toBe(closed);
    const one = await get(`/statements/${closed}`);
    expect(one.closed).toBe(true);
    expect(one.statement.closingPaise).toBe(listed.closingPaise);
    const pdf = await get(`/billing-statements/${listed.id}/pdf`);
    expect(pdf.pdfUrl).toBeTruthy();
    const [row] = await db.select().from(billingStatements).where(eq(billingStatements.id, listed.id));
    expect(row!.pdfKey).toBeTruthy();
    expect(row!.pdfUrl).toBeNull();

    expect((await get(`/tax-statements/tcs?period=${closed}`)).withheldPaise).toBe(one.statement.totals.tcsPaise);
    expect((await get('/tax-statements/tds?period=2026-Q3')).tdsPaise).toBe(0);
  });
});
