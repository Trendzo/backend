/**
 * TCS: one rounding rule, one source for the rate (an effective-dated schedule), and every payout row
 * records the rate its TCS was taken at.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { orders, payoutOrders, tcsRates } from '@/db/schema/index.js';
import { newId } from '@/shared/ids.js';
import { computeTcs, readTcsRateBp } from '@/shared/money/tcs.js';
import { runCycle } from '@/shared/settlement/run-cycle.js';
import { createMoneyWorld, makeClosedOrder, retireOutboxBacklog } from './helpers/money-kit.js';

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

describe('computeTcs', () => {
  it('floors, never goes negative, and is exact for large amounts', () => {
    expect(computeTcs(10_000, 100)).toBe(100);
    expect(computeTcs(9_999, 100)).toBe(99); // floor, not round
    expect(computeTcs(0, 100)).toBe(0);
    expect(computeTcs(-500, 100)).toBe(0);
    expect(computeTcs(500, 0)).toBe(0);
    expect(computeTcs(9_007_199_254_740_000, 150)).toBe(Number((9_007_199_254_740_000n * 150n) / 10_000n));
  });
});

describe('the rate schedule', () => {
  it('the rate in force is the latest one that has started', async () => {
    const t = Date.UTC(2100 + Math.floor(Math.random() * 500), 0, 1);
    const early = new Date(t);
    const late = new Date(t + 86_400_000 * 100);
    const current = await readTcsRateBp(db);
    await db.insert(tcsRates).values([
      { id: newId('tcsr'), rateBp: 125, effectiveFrom: early },
      { id: newId('tcsr'), rateBp: 50, effectiveFrom: late },
    ]);
    expect(await readTcsRateBp(db, new Date(t + 86_400_000))).toBe(125);
    expect(await readTcsRateBp(db, new Date(late.getTime() - 1))).toBe(125);
    expect(await readTcsRateBp(db, late)).toBe(50);
    // A change dated in the future does not touch what applies now.
    expect(await readTcsRateBp(db)).toBe(current);
  });

  it('two rates cannot start at the same instant, and a rate stays within 0-100%', async () => {
    const at = new Date(Date.UTC(3000 + Math.floor(Math.random() * 500), 5, 1));
    await db.insert(tcsRates).values({ id: newId('tcsr'), rateBp: 100, effectiveFrom: at });
    await expect(db.insert(tcsRates).values({ id: newId('tcsr'), rateBp: 200, effectiveFrom: at })).rejects.toThrow();
    await expect(db.insert(tcsRates).values({ id: newId('tcsr'), rateBp: 10_001, effectiveFrom: new Date(at.getTime() + 1000) })).rejects.toThrow();
  });
});

describe('a payout records the rate its TCS was taken at', () => {
  it('uses the order\'s own snapshot, and keeps it', async () => {
    const world = await createMoneyWorld(app);
    const order = await makeClosedOrder(world);
    // The order was placed under 2.5%; whatever the schedule says today, its payout row says 2.5%.
    await db.update(orders).set({ tcsRateBpSnap: 250 }).where(eq(orders.id, order.id));
    await runCycle({
      storeId: world.storeId, cutoff: new Date(), bankAccountId: world.bankAccountId,
      actor: { type: 'admin', id: world.adminId },
    });
    const [row] = await db.select().from(payoutOrders).where(and(eq(payoutOrders.orderId, order.id)));
    expect(row!.tcsRateBpSnap).toBe(250);
    expect(row!.tcsPaise).toBe(BigInt(computeTcs(Number(order.itemsSubtotalPaise), 250)));
  });
});
