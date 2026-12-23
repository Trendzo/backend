/**
 * Manual bank-transfer rail (plan 2.4e/f): approvals + audit on every payout money action,
 * validated unique UTR, bank-statement matching, immutable IST statements.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { auditLog, billingStatements, payouts, platformConfig } from '@/db/schema/index.js';
import { istMonthBounds } from '@/shared/settlement/statement.js';
import { parseBankStatementCsv, rupeesToPaise } from '@/shared/settlement/bank-statement.js';
import { runCycle } from '@/shared/settlement/run-cycle.js';
import { backdateStore, createMoneyWorld, makeClosedOrder, type MoneyWorld } from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

const KINDS = ['payout_run', 'payout_initiate', 'payout_complete'];
const setThreshold = async (value: number | null) => {
  for (const k of KINDS) {
    const key = `approval_threshold_paise.${k}`;
    if (value === null) await db.delete(platformConfig).where(eq(platformConfig.key, key));
    else await db.insert(platformConfig).values({ key, value }).onConflictDoUpdate({ target: platformConfig.key, set: { value } });
  }
};

const post = (world: MoneyWorld, url: string, payload: unknown) =>
  app.inject({
    method: 'POST',
    url: `/api/v1/admin${url}`,
    headers: { authorization: `Bearer ${world.adminToken}` },
    payload: payload as object,
  });

async function runViaApi(world: MoneyWorld, extra: Record<string, unknown> = { reason: 'weekly settlement' }) {
  const res = await post(world, '/payouts/run-cycle', {
    storeId: world.storeId,
    cutoff: new Date().toISOString(),
    bankAccountId: world.bankAccountId,
    ...extra,
  });
  return res;
}

describe('payout actions are gated and audited', () => {
  it('refuses every money action without approval or reason, and audits the ones that pass', async () => {
    const world = await createMoneyWorld(app);
    await makeClosedOrder(world);
    try {
      await setThreshold(null); // unset = approval required for every amount (fails closed)
      const blocked = await runViaApi(world);
      expect(blocked.statusCode).toBe(403);
      expect(await db.select().from(payouts).where(eq(payouts.storeId, world.storeId))).toHaveLength(0);

      await setThreshold(10_000_000_000);
      const noReason = await runViaApi(world, {});
      expect(noReason.statusCode).toBeGreaterThanOrEqual(400);
      const run = await runViaApi(world);
      expect(run.statusCode).toBe(200);
      const payoutId = JSON.parse(run.body).data.payoutId as string;

      const init = await post(world, `/payouts/${payoutId}/initiate`, { reason: 'transfer from settlement account' });
      expect(init.statusCode).toBe(200);
      const [p] = await db.select().from(payouts).where(eq(payouts.id, payoutId));
      expect(p?.gatewayPayoutId).toBeNull(); // no more PAY-SIM ids

      const audits = await db.select().from(auditLog).where(eq(auditLog.resourceId, payoutId));
      expect(audits.map((a) => a.action)).toContain('payout.initiate');
    } finally {
      await setThreshold(null);
    }
  });
});

describe('the UTR is the proof of transfer', () => {
  async function processingPayout(world: MoneyWorld) {
    await makeClosedOrder(world);
    const { payoutId } = await runCycle({
      storeId: world.storeId,
      cutoff: new Date(),
      bankAccountId: world.bankAccountId,
      actor: { type: 'admin', id: world.adminId },
    });
    await post(world, `/payouts/${payoutId}/initiate`, { reason: 'wire it' });
    return payoutId;
  }

  it('validates the format, normalises it, and refuses to reuse one', async () => {
    const world = await createMoneyWorld(app);
    const other = await createMoneyWorld(app);
    await setThreshold(10_000_000_000);
    const a = await processingPayout(world);
    const b = await processingPayout(other);
    try {
      const bad = await post(world, `/payouts/${a}/mark-complete`, { bankConfirmationRef: 'too short!!', reason: 'paid in full' });
      expect(bad.statusCode).toBe(422);

      const utr = `HDFC${Date.now()}`.slice(0, 16);
      const ok = await post(world, `/payouts/${a}/mark-complete`, { bankConfirmationRef: ` ${utr.toLowerCase()} `, reason: 'paid in full' });
      expect(ok.statusCode).toBe(200);
      const [p] = await db.select().from(payouts).where(eq(payouts.id, a));
      expect(p?.bankConfirmationRef).toBe(utr);
      expect(p?.status).toBe('completed');

      const reused = await post(other, `/payouts/${b}/mark-complete`, { bankConfirmationRef: utr, reason: 'paid in full' });
      expect(reused.statusCode).toBe(409);
      const [still] = await db.select().from(payouts).where(eq(payouts.id, b));
      expect(still?.status).toBe('processing');
    } finally {
      await setThreshold(null);
    }
  });

  it('bank statement lines match by UTR and exact amount', async () => {
    const world = await createMoneyWorld(app);
    await setThreshold(10_000_000_000);
    const id = await processingPayout(world);
    try {
      const utr = `UTIB${Date.now()}`.slice(0, 16);
      await post(world, `/payouts/${id}/mark-complete`, { bankConfirmationRef: utr, reason: 'paid in full' });
      const [p] = await db.select().from(payouts).where(eq(payouts.id, id));
      const rupees = (Number(p!.netPaise) / 100).toFixed(2);

      const csv = [`Date,UTR No,Debit Amount`, `19/12/2026,${utr},"${rupees}"`, `19/12/2026,${utr}X,10.00`, `19/12/2026,NEFT0000000001,${(Number(p!.netPaise) / 100 + 1).toFixed(2)}`].join('\n');
      const res = await post(world, '/payouts/bank-statement', { csv });
      expect(res.statusCode).toBe(200);
      const results = JSON.parse(res.body).data.results as Array<{ result: string }>;
      expect(results.map((r) => r.result)).toEqual(['matched', 'unknown_utr', 'unknown_utr']);

      const wrongAmount = await post(world, '/payouts/bank-statement', { csv: `utr,amount\n${utr},${(Number(p!.netPaise) / 100 + 1).toFixed(2)}` });
      expect((JSON.parse(wrongAmount.body).data.results[0] as { result: string }).result).toBe('amount_mismatch');
      const again = await post(world, '/payouts/bank-statement', { csv: `utr,amount\n${utr},${rupees}` });
      expect((JSON.parse(again.body).data.results[0] as { result: string }).result).toBe('already_matched');
      const [matched] = await db.select().from(payouts).where(eq(payouts.id, id));
      expect(matched?.statementMatchedAt).toBeTruthy();
    } finally {
      await setThreshold(null);
    }
  });

  it('parses amounts without floating point and rejects a CSV with no UTR column', () => {
    expect(rupeesToPaise('₹ 1,23,456.7')).toBe(12_345_670n);
    expect(rupeesToPaise('0.1')).toBe(10n);
    expect(rupeesToPaise('12.345')).toBeNull();
    expect(() => parseBankStatementCsv('date,narration\n1,2')).toThrow();
    expect(parseBankStatementCsv('utr,amount\nabc,x').errors).toHaveLength(1);
  });
});

describe('monthly statements', () => {
  it('months are IST calendar months', () => {
    const { start, end } = istMonthBounds('2026-04');
    expect(start.toISOString()).toBe('2026-03-31T18:30:00.000Z');
    expect(end.toISOString()).toBe('2026-04-30T18:30:00.000Z');
    expect(() => istMonthBounds('2026-13')).toThrow();
  });

  it('closing sums the live payouts and a closed statement is never rewritten', async () => {
    const world = await createMoneyWorld(app);
    await makeClosedOrder(world);
    const { payoutId } = await runCycle({
      storeId: world.storeId,
      cutoff: new Date(),
      bankAccountId: world.bankAccountId,
      actor: { type: 'admin', id: world.adminId },
    });
    // Only a finished month can be closed.
    await backdateStore(world.storeId, 40);
    const [p] = await db.select().from(payouts).where(eq(payouts.id, payoutId));
    const ist = new Date(p!.cycleEnd.getTime() + 5.5 * 3_600_000);
    const period = `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}`;

    const first = await post(world, '/billing/close', { period });
    expect(first.statusCode).toBe(200);
    const [stmt] = await db
      .select()
      .from(billingStatements)
      .where(and(eq(billingStatements.storeId, world.storeId), eq(billingStatements.period, period)));
    expect(stmt?.status).toBe('closed');
    expect(stmt?.netPayoutPaise).toBe(p?.netPaise);
    expect(stmt?.commissionPaise).toBe(p?.commissionPaise);
    expect(stmt?.tcsPaise).toBe(p?.tcsPaise);

    // A later payout in the same month must not change the closed statement.
    await makeClosedOrder(world);
    await new Promise((r) => setTimeout(r, 5));
    await runCycle({ storeId: world.storeId, cutoff: new Date(), bankAccountId: world.bankAccountId, actor: { type: 'admin', id: world.adminId } });
    const second = await post(world, '/billing/close', { period });
    const row = JSON.parse(second.body).data.statements.find((s: { storeId: string }) => s.storeId === world.storeId);
    expect(row.alreadyExisted).toBe(true);
    const [after] = await db.select().from(billingStatements).where(eq(billingStatements.id, stmt!.id));
    expect(after?.netPayoutPaise).toBe(stmt?.netPayoutPaise);
  });
});
