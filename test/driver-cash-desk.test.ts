/**
 * Phase 7.7: the driver cash desk. A driver the platform owes is repaid through a keyed, capped, approved ledger
 * entry; suspending a driver who holds cash needs an explicit yes; a deposit cannot be confirmed for cash the
 * driver no longer holds; the balance is summed as bigint.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { auditLog, deliveryAgents, driverCashDeposits, driverCashLedger, platformConfig } from '@/db/schema/index.js';
import { computeDriverCashTotals } from '@/shared/driver-cash/balance.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { auth, body, createMoneyWorld, raceAll } from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
let adminToken: string;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
  adminToken = (await createMoneyWorld(app)).adminToken;
  await db
    .insert(platformConfig)
    .values({ key: 'approval_threshold_paise.driver_reimbursement', value: 10_000_000_000 })
    .onConflictDoUpdate({ target: platformConfig.key, set: { value: 10_000_000_000 } });
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

let seq = 0;
async function driverWith(entries: Array<{ kind: 'collected' | 'refund_paid' | 'deposited'; amount: number }>) {
  const id = newId(IdPrefix.Driver);
  await db.insert(deliveryAgents).values({ id, phone: `+9198${Date.now().toString().slice(-7)}${++seq}`.slice(0, 13), name: 'Cash Driver' });
  for (const e of entries) {
    await db.insert(driverCashLedger).values({ id: newId(IdPrefix.DriverCashLedger), driverId: id, entryKind: e.kind, amountPaise: e.amount });
  }
  return id;
}
const post = (url: string, payload: unknown = {}) =>
  app.inject({ method: 'POST', url: `/api/v1/admin/drivers${url}`, headers: auth(adminToken), payload: payload as object });
const reimburse = (id: string, amountPaise: number, key: string) =>
  post(`/${id}/cash/reimburse`, { amountPaise, idempotencyKey: key, reason: 'paid refund from own pocket' });
const outstanding = async (id: string) => (await computeDriverCashTotals(db, id)).outstandingPaise;

describe('repaying a driver the platform owes', () => {
  it('brings the balance back toward zero and never past it', async () => {
    const id = await driverWith([{ kind: 'refund_paid', amount: 30_000 }]);
    expect(await outstanding(id)).toBe(-30_000);
    expect((await reimburse(id, 10_000, `dr-${id}-1`)).statusCode).toBe(200);
    expect(await outstanding(id)).toBe(-20_000);
    const over = await reimburse(id, 25_000, `dr-${id}-2`);
    expect(over.statusCode).toBe(409);
    expect(body(over).error.details.owedPaise).toBe(20_000);
    expect((await reimburse(id, 20_000, `dr-${id}-3`)).statusCode).toBe(200);
    expect(await outstanding(id)).toBe(0);
    expect((await reimburse(id, 1, `dr-${id}-4`)).statusCode).toBe(409);
  });

  it('is keyed: a retry returns the same repayment, a reused key with another amount is refused', async () => {
    const id = await driverWith([{ kind: 'refund_paid', amount: 30_000 }]);
    const key = `dr-${id}-k`;
    const a = await reimburse(id, 10_000, key);
    const b = await reimburse(id, 10_000, key);
    expect(body(b).data.id).toBe(body(a).data.id);
    expect(body(b).data.replayed).toBe(true);
    expect((await reimburse(id, 12_000, key)).statusCode).toBe(409);
    expect(await outstanding(id)).toBe(-20_000);
  });

  it('ten repayments at once never repay more than is owed', async () => {
    const id = await driverWith([{ kind: 'refund_paid', amount: 30_000 }]);
    const raced = await raceAll(10, (i) => reimburse(id, 10_000, `dr-${id}-r${i}`));
    expect(raced.fulfilled.filter((r) => r.statusCode === 200)).toHaveLength(3);
    expect(await outstanding(id)).toBe(0);
  });

  it('is audited, and above the threshold waits for a second admin', async () => {
    const id = await driverWith([{ kind: 'refund_paid', amount: 30_000 }]);
    await db.update(platformConfig).set({ value: 1_000 }).where(eq(platformConfig.key, 'approval_threshold_paise.driver_reimbursement'));
    try {
      const res = await reimburse(id, 10_000, `dr-${id}-gate`);
      expect(res.statusCode).toBe(403);
      expect(body(res).error.details.approvalId).toBeTruthy();
      expect(await outstanding(id)).toBe(-30_000);
    } finally {
      await db.update(platformConfig).set({ value: 10_000_000_000 }).where(eq(platformConfig.key, 'approval_threshold_paise.driver_reimbursement'));
    }
    expect((await reimburse(id, 10_000, `dr-${id}-ok`)).statusCode).toBe(200);
    const rows = await db.select().from(auditLog).where(eq(auditLog.action, 'driver_cash.reimburse'));
    expect(rows.length).toBeGreaterThan(0);
  });

  it('the database refuses a repayment with no key or no admin', async () => {
    const id = await driverWith([]);
    await expect(
      db.insert(driverCashLedger).values({ id: newId(IdPrefix.DriverCashLedger), driverId: id, entryKind: 'reimbursement', amountPaise: 5 }),
    ).rejects.toThrow();
  });
});

describe('suspending a driver who holds cash', () => {
  it('needs an explicit acknowledgement, and then records the amount held', async () => {
    const id = await driverWith([{ kind: 'collected', amount: 450_000 }]);
    const refused = await post(`/${id}/suspend`, {});
    expect(refused.statusCode).toBe(409);
    expect(body(refused).error.details.outstandingPaise).toBe(450_000);
    expect((await db.query.deliveryAgents.findFirst({ where: eq(deliveryAgents.id, id) }))!.status).not.toBe('suspended');
    const done = await post(`/${id}/suspend`, { acknowledgeOutstandingCash: true, reason: 'left the job' });
    expect(done.statusCode, done.body).toBe(200);
    const [a] = await db.select().from(auditLog).where(eq(auditLog.resourceId, id));
    expect((a!.after as { outstandingCashPaise: number }).outstandingCashPaise).toBe(450_000);
  });

  it('a driver holding nothing is suspended without ceremony', async () => {
    const id = await driverWith([]);
    expect((await post(`/${id}/suspend`, {})).statusCode).toBe(200);
  });
});

describe('confirming a deposit', () => {
  it('is refused for cash the driver no longer holds', async () => {
    const id = await driverWith([{ kind: 'collected', amount: 50_000 }]);
    const depositId = newId(IdPrefix.DriverCashDeposit);
    await db.insert(driverCashDeposits).values({ id: depositId, driverId: id, amountPaise: 50_000 });
    // He paid a refund out of his pocket after declaring the deposit.
    await db.insert(driverCashLedger).values({ id: newId(IdPrefix.DriverCashLedger), driverId: id, entryKind: 'refund_paid', amountPaise: 20_000 });
    const res = await post(`/${id}/cash/deposits/${depositId}/confirm`, {});
    expect(res.statusCode).toBe(409);
    expect(body(res).error.details.outstandingPaise).toBe(30_000);
    expect((await db.query.driverCashDeposits.findFirst({ where: eq(driverCashDeposits.id, depositId) }))!.status).toBe('pending');
  });

  it('succeeds for cash he holds, and is audited', async () => {
    const id = await driverWith([{ kind: 'collected', amount: 50_000 }]);
    const depositId = newId(IdPrefix.DriverCashDeposit);
    await db.insert(driverCashDeposits).values({ id: depositId, driverId: id, amountPaise: 50_000 });
    expect((await post(`/${id}/cash/deposits/${depositId}/confirm`, {})).statusCode).toBe(200);
    expect(await outstanding(id)).toBe(0);
    const rows = await db.select().from(auditLog).where(eq(auditLog.resourceId, depositId));
    expect(rows).toHaveLength(1);
  });
});

describe('the balance is summed as bigint', () => {
  it('a lifetime above the int range does not overflow', async () => {
    const id = await driverWith([]);
    for (let i = 0; i < 3; i++) {
      await db.insert(driverCashLedger).values({ id: newId(IdPrefix.DriverCashLedger), driverId: id, entryKind: 'collected', amountPaise: 1_000_000_000 });
    }
    expect(await outstanding(id)).toBe(3_000_000_000);
  });
});
