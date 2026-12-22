/**
 * CHARACTERIZATION TESTS: POS day close and the admin wallet writer (audit POS-P1, LED-F7).
 * Pin today's behaviour, defects included; rewrite deliberately when a phase fixes one.
 * POS-P1 was fixed in Phase 6: the day session is enforced (see test/pos-day-session.test.ts for the full set).
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { auditLog, consumerWallets, posDaySessions, posSales } from '@/db/schema/index.js';
import { newId } from '@/shared/ids.js';
import { auth, createMoneyWorld, data } from '../helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('POS-P1: a closed business day stops sales', () => {
  it('a sale rung up AFTER the day is closed is refused, so the closed count is never stale', async () => {
    const world = await createMoneyWorld(app, { posBilling: true, stock: 50 });
    const open = await app.inject({
      method: 'POST',
      url: '/api/v1/retailer/pos/day/open',
      headers: auth(world.retailerToken),
      payload: { openingFloatPaise: 0 },
    });
    expect(open.statusCode, open.body).toBe(200);
    const close = await app.inject({
      method: 'POST',
      url: '/api/v1/retailer/pos/day/close',
      headers: auth(world.retailerToken),
      payload: { countedCashPaise: 0 },
    });
    expect(close.statusCode, close.body).toBe(200);

    const quote = await app.inject({
      method: 'POST',
      url: '/api/v1/retailer/pos/quote',
      headers: auth(world.retailerToken),
      payload: { lines: [{ variantId: world.variantId, qty: 1 }] },
    });
    const payable = data(quote).payablePaise as number;
    const sale = await app.inject({
      method: 'POST',
      url: '/api/v1/retailer/pos/sales',
      headers: auth(world.retailerToken),
      payload: {
        idempotencyKey: newId('idem'),
        lines: [{ variantId: world.variantId, qty: 1 }],
        tenders: [{ method: 'cash', amountPaise: payable, tenderedPaise: payable }],
      },
    });

    expect(sale.statusCode, sale.body).toBe(409);
    expect(JSON.parse(sale.body).error.code).toBe('pos_day_closed');
    const sessions = await db.select().from(posDaySessions).where(eq(posDaySessions.storeId, world.storeId));
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.status).toBe('closed');
    expect(sessions[0]!.expectedCashPaise).toBe(0);
    const sales = await db.select().from(posSales).where(eq(posSales.storeId, world.storeId));
    expect(sales).toHaveLength(0); // nothing was rung up behind the closed count
  });
});

describe('LED-F7: admin wallet adjustment', () => {
  it('has no cap, no second approver and no idempotency: the same call twice credits twice', async () => {
    const world = await createMoneyWorld(app);
    const call = () =>
      app.inject({
        method: 'POST',
        url: `/api/v1/admin/loyalty/consumers/${world.consumerId}/wallet/adjust`,
        headers: auth(world.adminToken),
        payload: { amountPaise: 99_999_900, note: 'characterization' },
      });
    expect((await call()).statusCode).toBe(200);
    expect((await call()).statusCode).toBe(200);
    const wallet = await db.query.consumerWallets.findFirst({
      where: eq(consumerWallets.consumerId, world.consumerId),
    });
    expect(wallet!.balancePaise).toBe(2 * 99_999_900);
  });

  it('the adjustment is not recorded in audit_log', async () => {
    const world = await createMoneyWorld(app);
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/loyalty/consumers/${world.consumerId}/wallet/adjust`,
      headers: auth(world.adminToken),
      payload: { amountPaise: 500, note: 'characterization' },
    });
    const rows = await db.select().from(auditLog).where(eq(auditLog.resourceId, world.consumerId));
    expect(rows).toHaveLength(0);
  });
});
