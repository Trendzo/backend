/**
 * Settlement history (plan 2.3): reconstructing what legacy payouts paid, reporting what cannot
 * be proven, and paying the rest only through an approved historical run.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { orders, payoutOrders, payouts, platformConfig, settlementExceptions } from '@/db/schema/index.js';
import { findOwedOrderIds, reconstructLegacyPayouts } from '@/shared/settlement/reconstruct.js';
import { runCycle } from '@/shared/settlement/run-cycle.js';
import {
  closeOrder,
  createMoneyWorld,
  driveToDelivered,
  placeOrder,
  type MoneyWorld,
} from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

const DAY = 86_400_000;
const setConfig = (key: string, value: unknown) =>
  db
    .insert(platformConfig)
    .values({ key, value })
    .onConflictDoUpdate({ target: platformConfig.key, set: { value } });

/** An old-style payout (totals only) that was created while the order was still delivered. */
async function legacyPayout(world: MoneyWorld, grossPaise: bigint, id: string) {
  await db.insert(payouts).values({
    id,
    storeId: world.storeId,
    cycleStart: new Date(Date.now() - 14 * DAY),
    cycleEnd: new Date(Date.now() - 3 * DAY),
    calcVersion: 1,
    grossPaise,
    commissionPaise: 0n,
    netPaise: grossPaise,
    bankAccountId: world.bankAccountId,
    status: 'pending',
  });
}

/** Deliver an order, let `payoutFor` record a legacy payout over it, then close it (aged 10 days). */
async function deliveredThenLegacyPaidThenClosed(world: MoneyWorld, gross?: (grand: number) => bigint) {
  const { orderId } = await placeOrder(world, {});
  await driveToDelivered(world, orderId);
  const [o] = await db.select().from(orders).where(eq(orders.id, orderId));
  const payoutId = `pyo_legacy_${orderId.slice(-12)}`;
  await legacyPayout(world, gross ? gross(o!.grandTotalPaise) : BigInt(o!.grandTotalPaise), payoutId);
  await new Promise((r) => setTimeout(r, 5));
  await closeOrder(orderId);
  return { orderId, payoutId };
}

describe('reconstructing legacy payouts', () => {
  it('claims the orders a payout provably paid, so they are never paid again', async () => {
    const world = await createMoneyWorld(app);
    const { orderId, payoutId } = await deliveredThenLegacyPaidThenClosed(world);

    const report = await reconstructLegacyPayouts(db);
    expect(report.ordersClaimed).toBeGreaterThanOrEqual(1);
    const [claim] = await db.select().from(payoutOrders).where(eq(payoutOrders.orderId, orderId));
    expect(claim?.payoutId).toBe(payoutId);
    expect(claim?.calcVersion).toBe(1);

    await expect(
      runCycle({ storeId: world.storeId, cutoff: new Date(), bankAccountId: world.bankAccountId, actor: { type: 'admin', id: world.adminId } }),
    ).rejects.toMatchObject({ httpStatus: 409 });

    const again = await reconstructLegacyPayouts(db); // idempotent
    expect(again.ordersClaimed).toBe(0);
  });

  it('a payout that does not add up claims nothing and is reported', async () => {
    const world = await createMoneyWorld(app);
    const { orderId, payoutId } = await deliveredThenLegacyPaidThenClosed(world, (g) => BigInt(g) + 1n);

    await reconstructLegacyPayouts(db);
    expect(await db.select().from(payoutOrders).where(eq(payoutOrders.orderId, orderId))).toHaveLength(0);
    const [ex] = await db
      .select()
      .from(settlementExceptions)
      .where(and(eq(settlementExceptions.payoutId, payoutId), eq(settlementExceptions.kind, 'reconstruction_mismatch')));
    expect(ex?.status).toBe('open');
    expect(ex?.foundPaise).toBe(ex!.expectedPaise - 1n);
    expect(ex?.orderIds).toEqual([orderId]);
  });

  it('an order two payouts both paid stays with the earliest and the second is a duplicate exception', async () => {
    const world = await createMoneyWorld(app);
    const { orderId, payoutId } = await deliveredThenLegacyPaidThenClosed(world);
    // A second legacy payout, created later, over the same window.
    const [o] = await db.select().from(orders).where(eq(orders.id, orderId));
    const secondId = `${payoutId}_b`;
    await legacyPayout(world, BigInt(o!.grandTotalPaise), secondId);
    // It must look like it ran while the order was still delivered.
    await db.update(payouts).set({ createdAt: new Date(Date.now() - 20 * DAY) }).where(eq(payouts.id, payoutId));
    await db.update(payouts).set({ createdAt: new Date(Date.now() - 19 * DAY) }).where(eq(payouts.id, secondId));

    await reconstructLegacyPayouts(db);
    const [claim] = await db.select().from(payoutOrders).where(eq(payoutOrders.orderId, orderId));
    expect(claim?.payoutId).toBe(payoutId);
    const [dup] = await db
      .select()
      .from(settlementExceptions)
      .where(and(eq(settlementExceptions.payoutId, secondId), eq(settlementExceptions.kind, 'duplicate_payment')));
    expect(dup?.orderIds).toEqual([orderId]);
    expect(dup?.foundPaise).toBe(BigInt(o!.grandTotalPaise));
  });
});

describe('the owed list and the historical run', () => {
  async function owedWorld() {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    await driveToDelivered(world, orderId);
    await closeOrder(orderId);
    // The cut-over is "now": the order above was delivered (10 days ago) before it.
    await setConfig('settlement_cutover_at', new Date().toISOString());
    return { world, orderId };
  }
  const restore = () => setConfig('settlement_cutover_at', '2000-01-01T00:00:00.000Z');
  const run = (world: MoneyWorld, orderIds: string[], extra: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/admin/payouts/historical-run',
      headers: { authorization: `Bearer ${world.adminToken}` },
      payload: { storeId: world.storeId, orderIds, bankAccountId: world.bankAccountId, ...extra },
    });

  it('lists an unclaimed pre-cut-over closed order, and the automatic run will not touch it', async () => {
    const { world, orderId } = await owedWorld();
    try {
      expect(await findOwedOrderIds(db, { storeId: world.storeId })).toEqual([orderId]);
      await expect(
        runCycle({ storeId: world.storeId, cutoff: new Date(), bankAccountId: world.bankAccountId, actor: { type: 'admin', id: world.adminId } }),
      ).rejects.toMatchObject({ httpStatus: 409 });
    } finally {
      await restore();
    }
  });

  it('pays it only through an approved run, once', async () => {
    const { world, orderId } = await owedWorld();
    try {
      // No threshold configured: approval is mandatory for every amount (fails closed).
      const blocked = await run(world, [orderId], { reason: 'owed since the old selector skipped it' });
      expect(blocked.statusCode).toBe(403);
      expect(await db.select().from(payoutOrders).where(eq(payoutOrders.orderId, orderId))).toHaveLength(0);

      await setConfig('approval_threshold_paise.historical_settlement', 100_000_000);
      const missingReason = await run(world, [orderId]);
      expect(missingReason.statusCode).toBeGreaterThanOrEqual(400);

      const paid = await run(world, [orderId], { reason: 'owed since the old selector skipped it' });
      expect(paid.statusCode).toBe(200);
      const [claim] = await db.select().from(payoutOrders).where(eq(payoutOrders.orderId, orderId));
      expect(claim?.calcVersion).toBe(2);
      expect(await findOwedOrderIds(db, { storeId: world.storeId })).toEqual([]);

      const twice = await run(world, [orderId], { reason: 'owed since the old selector skipped it' });
      expect(twice.statusCode).toBe(409);
    } finally {
      await db.delete(platformConfig).where(eq(platformConfig.key, 'approval_threshold_paise.historical_settlement'));
      await restore();
    }
  });

  it('an order in doubt is not owed until its exception is resolved', async () => {
    const world = await createMoneyWorld(app);
    const { orderId, payoutId } = await deliveredThenLegacyPaidThenClosed(world, (g) => BigInt(g) + 7n);
    await reconstructLegacyPayouts(db);
    await setConfig('settlement_cutover_at', new Date().toISOString());
    try {
      expect(await findOwedOrderIds(db, { storeId: world.storeId })).toEqual([]);
      const [ex] = await db.select().from(settlementExceptions).where(eq(settlementExceptions.payoutId, payoutId));
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/payouts/exceptions/${ex!.id}/resolve`,
        headers: { authorization: `Bearer ${world.adminToken}` },
        payload: { note: 'bank statement shows it was never sent' },
      });
      expect(res.statusCode).toBe(200);
      expect(await findOwedOrderIds(db, { storeId: world.storeId })).toEqual([orderId]);
      const again = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/payouts/exceptions/${ex!.id}/resolve`,
        headers: { authorization: `Bearer ${world.adminToken}` },
        payload: { note: 'again' },
      });
      expect(again.statusCode).toBe(409);
    } finally {
      await restore();
    }
  });
});
