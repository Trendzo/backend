/**
 * CHARACTERIZATION TESTS: settlement (docs/FINANCE_SYSTEMS_AUDIT_2026-12-18.md, SET-*).
 *
 * These pin what the code does TODAY, including the behaviour the audit calls a defect.
 * They are a safety net while Phase 2 rewrites settlement: a failure means behaviour
 * changed. When a phase fixes a finding, its test here is rewritten on purpose, as the
 * regression test of the fix, in the same commit. Never delete one to make a suite green.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { payouts } from '@/db/schema/index.js';
import { computeCycleAggregate } from '@/shared/settlement/payout-math.js';
import { runCycle } from '@/shared/settlement/run-cycle.js';
import {
  createMoneyWorld,
  driveToDelivered,
  makeClosedOrder,
  placeOrder,
  type MoneyWorld,
} from '../helpers/money-kit.js';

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
const window = (fromDays: number, toDays: number) => ({
  cycleStart: new Date(Date.now() + fromDays * DAY),
  cycleEnd: new Date(Date.now() + toDays * DAY),
});

async function deliveredOrder(world: MoneyWorld) {
  const { orderId } = await placeOrder(world, {});
  await driveToDelivered(world, orderId);
  return orderId;
}

describe('SET-F1: payouts only select status=delivered', () => {
  it('a delivered order is in the aggregate, the same order once closed is not', async () => {
    const world = await createMoneyWorld(app);
    const stillDelivered = await deliveredOrder(world);
    const closed = (await makeClosedOrder(world)).id;

    const aggregate = await computeCycleAggregate({ storeId: world.storeId, ...window(-30, 1) });

    expect(aggregate.includedOrderIds).toEqual([stillDelivered]);
    expect(aggregate.includedOrderIds).not.toContain(closed);
  });
});

describe('SET-F3: nothing links an order to the payout that paid it', () => {
  it('two payouts with overlapping windows both pay the same delivered order', async () => {
    const world = await createMoneyWorld(app);
    const orderId = await deliveredOrder(world);
    const start = new Date(Date.now() - DAY);
    const actor = { type: 'admin' as const, id: world.adminId };

    const first = await runCycle({
      storeId: world.storeId,
      cycleStart: start,
      cycleEnd: new Date(Date.now() + DAY),
      bankAccountId: world.bankAccountId,
      actor,
    });
    const second = await runCycle({
      storeId: world.storeId,
      cycleStart: start,
      cycleEnd: new Date(Date.now() + 2 * DAY),
      bankAccountId: world.bankAccountId,
      actor,
    });

    expect(first.aggregate.includedOrderIds).toEqual([orderId]);
    expect(second.alreadyExisted).toBe(false); // idempotency is only an exact cycleEnd match
    expect(second.aggregate.includedOrderIds).toEqual([orderId]);
    const rows = await db.select().from(payouts).where(eq(payouts.storeId, world.storeId));
    expect(rows).toHaveLength(2);
    expect(rows[0]!.grossPaise).toBe(rows[1]!.grossPaise); // the same order, paid twice
  });

  it('re-running the exact same cycleEnd is idempotent (the only guard that exists)', async () => {
    const world = await createMoneyWorld(app);
    await deliveredOrder(world);
    const input = {
      storeId: world.storeId,
      cycleStart: new Date(Date.now() - DAY),
      cycleEnd: new Date(Date.now() + DAY),
      bankAccountId: world.bankAccountId,
      actor: { type: 'admin' as const, id: world.adminId },
    };
    const first = await runCycle(input);
    const again = await runCycle(input);
    expect(again.alreadyExisted).toBe(true);
    expect(again.payoutId).toBe(first.payoutId);
  });
});

describe('SET-F5: post-payout recoveries are never written', () => {
  it('no source file inserts into post_payout_recoveries', () => {
    const root = resolve(process.cwd(), 'src');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.ts$/.test(name) && !/schema[\\/]/.test(full) && !/\.test\.ts$/.test(name)) {
          if (/insert\(\s*postPayoutRecoveries\s*\)/.test(readFileSync(full, 'utf8'))) offenders.push(full);
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
