/** Paid-in and paid-out: part of the day's expected cash, never more than the drawer holds. */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { newId } from '@/shared/ids.js';
import { db, pool } from '@/db/client.js';
import { drawerMovements, retailerAccounts, subRolePermissionOverrides, variants } from '@/db/schema/index.js';
import { auth, createMoneyWorld, uniquePhone, type MoneyWorld } from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
let world: MoneyWorld;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
  world = await createMoneyWorld(app, { posBilling: true });
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

let seq = 0;
async function call(method: 'GET' | 'POST', url: string, payload?: object, token = world.retailerToken) {
  const res = await app.inject({ method, url: `/api/v1/retailer/pos${url}`, headers: auth(token), ...(payload && { payload }) });
  return { status: res.statusCode, body: res.body, data: JSON.parse(res.body).data };
}
const move = (direction: 'in' | 'out', amountPaise: number, clientKey = `drawer-test-${++seq}`) =>
  call('POST', '/day/movements', { direction, amountPaise, reason: direction === 'in' ? 'float_top_up' : 'safe_drop', clientKey });

describe('drawer movements', () => {
  it('counts into the closed day, and repeats a retried request once', async () => {
    const k = 'drawer-test-retry';
    expect((await move('in', 500_00, k)).status).toBe(200);
    expect((await move('in', 500_00, k)).status).toBe(200);
    expect((await move('in', 600_00, k)).status).toBe(409);
    expect((await move('out', 200_00)).status).toBe(200);
    expect(await db.query.drawerMovements.findMany({ where: eq(drawerMovements.storeId, world.storeId) })).toHaveLength(2);

    const open = await call('GET', '/day/current');
    expect(open.data.expectedCashPaise).toBeNull();
    expect(open.data.cashPaidOutPaise).toBeNull();
    expect((await call('GET', '/day/movements')).data).toHaveLength(2);
  });

  it('never takes out more than the drawer holds, however many ask at once', async () => {
    // 300.00 is left from the first case.
    const results = await Promise.all([move('out', 200_00), move('out', 200_00)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('will not void a cash sale whose money has since been paid out', async () => {
    const [v] = await db.select().from(variants).where(eq(variants.storeId, world.storeId)).limit(1);
    const lines = [{ variantId: v!.id, qty: 1 }];
    const quote = await call('POST', '/quote', { lines });
    const sale = await call('POST', '/sales', {
      idempotencyKey: 'drawer-test-sale',
      lines,
      tenders: [{ method: 'cash', amountPaise: quote.data.payablePaise, tenderedPaise: quote.data.payablePaise }],
    });
    expect(sale.status, sale.body).toBe(200);
    // 100.00 was left; take out everything including the sale's cash, leaving less than the sale.
    expect((await move('out', 100_00 + quote.data.payablePaise - 1_00)).status).toBe(200);
    // Floor staff who were granted refunds still cannot overdraw the drawer.
    const id = newId('ret');
    await db.insert(retailerAccounts).values({
      id, storeId: world.storeId, email: `${id}@test.example`, phone: uniquePhone(), passwordHash: 'x', ownerName: 'Floor', subRole: 'staff', status: 'active',
    });
    await db.insert(subRolePermissionOverrides).values({ scope: 'retailer', subRole: 'staff', action: 'pos.refund', allowed: true }).onConflictDoNothing();
    const staff = signAccessToken({ sub: id, kind: 'retailer', subRole: 'staff' });
    const url = `/sales/${sale.data.saleId}/void`;
    const refused = await call('POST', url, { reason: 'wrong item' }, staff);
    expect(refused.status, refused.body).toBe(409);
    expect((await move('in', quote.data.payablePaise - 1_00)).status).toBe(200);
    expect((await call('POST', url, { reason: 'wrong item' }, staff)).status).toBe(200);
  });

  it('closes on float plus sales plus movements', async () => {
    const res = await call('POST', '/day/close', { countedCashPaise: 0 });
    expect(res.status, res.body).toBe(200);
    const after = await call('GET', '/day/current');
    const d = after.data;
    expect(d.expectedCashPaise).toBe(d.cashCollectedPaise - d.cashRefundedPaise + d.cashPaidInPaise - d.cashPaidOutPaise);
    expect(d.session.cashVariancePaise + d.expectedCashPaise).toBe(0);
    expect((await move('in', 1_00)).status).toBe(409);
  });
});
