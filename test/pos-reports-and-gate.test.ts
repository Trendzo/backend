/**
 * The counter's reports, receipts and gate: what the day summary says after a return, what a reprint is titled, who
 * may discard a parked bill, what still works when the store's POS is switched off mid-day, and that a role change
 * takes effect at once.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { auditLog, retailerAccounts, retailerStores } from '@/db/schema/index.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { makeAccount } from './helpers/retailer-fixtures.js';
import {
  addVariant,
  getSale,
  idemKey,
  makePosWorld,
  posCall,
  posData,
  posError,
  sell,
  sellRaw,
  validGstin,
  type PosWorld,
} from './helpers/pos-kit.js';

let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

async function takeBack(w: PosWorld, saleId: string, qty: number, token = w.owner.token) {
  const item = (await getSale(w, saleId, token)).items[0]!;
  const lines = [{ originalSaleItemId: item.id, qty }];
  const refundPaise = posData(await posCall(w, token, 'POST', `/sales/${saleId}/returns/quote`, { lines })).refundPaise as number;
  return posCall(w, token, 'POST', `/sales/${saleId}/returns`, {
    idempotencyKey: idemKey(),
    reason: 'size',
    lines,
    refundTenders: [{ method: 'cash', amountPaise: refundPaise }],
  });
}

describe('the day summary', () => {
  it('a sale and its full return net to zero, not minus the sale; top products net the returned units', async () => {
    const w = await makePosWorld(app);
    const a = await sell(w, { lines: [{ variantId: w.variantId, qty: 3 }] });
    const other = await addVariant(w, 20_000);
    await sell(w, { lines: [{ variantId: other.variantId, qty: 1 }] });
    expect((await takeBack(w, a.saleId, 1)).statusCode).toBe(200);

    const s = posData(await posCall(w, w.owner.token, 'GET', '/summary'));
    const totalSold = a.payablePaise + 20_000;
    const refunded = (await getSale(w, a.saleId)).payablePaise / 3;
    expect(s.saleCount).toBe(2);
    expect(s.returnCount).toBe(1);
    expect(s.refundsPaise).toBeGreaterThan(0);
    expect(s.netSalesPaise).toBe(totalSold - s.refundsPaise);
    expect(s.grossPayablePaise).toBe(totalSold);
    expect(Math.abs(s.refundsPaise - refunded)).toBeLessThan(2);

    const tee = s.topProducts.find((p: { qty: number }) => p.qty === 2);
    expect(tee, JSON.stringify(s.topProducts)).toBeDefined();
    expect(tee.revenuePaise).toBe(a.payablePaise - s.refundsPaise);

    // Everything sold and returned in full: net nothing.
    const w2 = await makePosWorld(app);
    const only = await sell(w2);
    expect((await takeBack(w2, only.saleId, 1)).statusCode).toBe(200);
    const z = posData(await posCall(w2, w2.owner.token, 'GET', '/summary'));
    expect(z.netSalesPaise).toBe(0);
  });
});

describe('a reprint says what the document is', () => {
  it('titles a sale, a return and a voided sale for what they are', async () => {
    const w = await makePosWorld(app);
    const kept = await sell(w);
    const ret = await takeBack(w, kept.saleId, 1);
    const voidable = await sell(w);
    await posCall(w, w.owner.token, 'POST', `/sales/${voidable.saleId}/void`, { reason: 'oops' });
    const title = async (id: string) => posData(await posCall(w, w.owner.token, 'GET', `/sales/${id}/receipt?format=json`)).title as string;
    expect(await title(posData(ret).returnSaleId)).toBe('CREDIT NOTE');
    expect(await title(voidable.saleId)).toBe('VOID: TAX INVOICE');
  });
});

describe('parked bills', () => {
  it('only the cashier who parked it, or a manager, may discard it, and it is audited', async () => {
    const w = await makePosWorld(app);
    const other = await makeAccount(w.storeId, 'staff');
    const park = async () =>
      posData(await posCall(w, w.staff.token, 'POST', '/sales/hold', { idempotencyKey: idemKey(), lines: [{ variantId: w.variantId, qty: 1 }] })).saleId as string;
    const first = await park();
    const denied = await posCall(w, other.token, 'DELETE', `/sales/${first}`);
    expect(denied.statusCode).toBe(403);
    expect((await posCall(w, w.staff.token, 'DELETE', `/sales/${first}`)).statusCode).toBe(200);
    const second = await park();
    expect((await posCall(w, w.manager.token, 'DELETE', `/sales/${second}`)).statusCode).toBe(200);
    const rows = await db.select().from(auditLog).where(and(eq(auditLog.action, 'pos.held.discard'), eq(auditLog.resourceId, second)));
    expect(rows).toHaveLength(1);
  });
});

describe('the gate', () => {
  it('a store whose POS is switched off mid-day can still take sales back, read, and close the day, but not sell', async () => {
    const w = await makePosWorld(app);
    const sold = await sell(w);
    await db.update(retailerStores).set({ posBillingEnabled: false }).where(eq(retailerStores.id, w.storeId));
    expect((await sellRaw(w)).statusCode).toBe(403);
    expect((await posCall(w, w.owner.token, 'GET', '/summary')).statusCode).toBe(200);
    expect((await posCall(w, w.owner.token, 'GET', `/sales/${sold.saleId}`)).statusCode).toBe(200);
    expect((await takeBack(w, sold.saleId, 1)).statusCode).toBe(200);
    const close = await posCall(w, w.owner.token, 'POST', '/day/close', { countedCashPaise: 0 });
    expect(close.statusCode, close.body).toBe(200);
  });

  it('a role change or a closed account takes effect at once, not when the token expires', async () => {
    const w = await makePosWorld(app);
    const sold = await sell(w);
    // The manager's token still says "manager"; the account is now staff.
    await db.update(retailerAccounts).set({ subRole: 'staff' }).where(eq(retailerAccounts.id, w.manager.id));
    const refund = await posCall(w, w.manager.token, 'POST', `/sales/${sold.saleId}/void`, { reason: 'x' });
    expect(refund.statusCode).toBe(403);
    await db.update(retailerAccounts).set({ status: 'terminated' }).where(eq(retailerAccounts.id, w.staff.id));
    expect((await posCall(w, w.staff.token, 'GET', '/held')).statusCode).toBe(403);
  });
});

describe('searching', () => {
  it('treats % and _ in a search as the characters they are', async () => {
    const w = await makePosWorld(app);
    await sell(w);
    const res = await posCall(w, w.owner.token, 'GET', '/sales?q=%25');
    expect(posData(res).rows).toHaveLength(0);
    const phone = await posCall(w, w.owner.token, 'GET', '/customers?phone=%25%25%25');
    expect(posData(phone)).toHaveLength(0);
  });
});

describe('the scan stream', () => {
  it('opens only with a short-lived ticket; the access token is not one; a switched-off store is refused', async () => {
    const w = await makePosWorld(app);
    const stream = (q: string) => app.inject({ method: 'GET', url: `/api/v1/retailer/pos/scan/stream?${q}` });
    expect((await stream('')).statusCode).toBe(401);
    expect((await stream(`ticket=${w.owner.token}`)).statusCode).toBe(401);
    expect((await stream(`token=${w.owner.token}`)).statusCode).toBe(401);
    const ticket = posData(await posCall(w, w.owner.token, 'POST', '/scan/stream-ticket', {})).ticket as string;
    // The ticket is not a login for any other route.
    const asLogin = await app.inject({ method: 'GET', url: '/api/v1/retailer/pos/summary', headers: { authorization: `Bearer ${ticket}` } });
    expect([401, 403]).toContain(asLogin.statusCode);
    await db.update(retailerStores).set({ posBillingEnabled: false }).where(eq(retailerStores.id, w.storeId));
    expect((await stream(`ticket=${ticket}`)).statusCode).toBe(403);
  });
});

describe('printer host', () => {
  const put = (w: PosWorld, body: object) => posCall(w, w.owner.token, 'PUT', '/printer-config', body);

  it('takes a LAN address and nothing the server could be turned against', async () => {
    const w = await makePosWorld(app);
    expect((await put(w, { connection: 'network', host: '192.168.1.50', port: 9100 })).statusCode).toBe(200);
    expect((await put(w, { connection: 'network', host: '10.0.0.5', port: 9100 })).statusCode).toBe(200);
    for (const host of ['127.0.0.1', 'localhost', '169.254.169.254', '172.31.41.2', '172.17.0.2', '172.18.0.2', '10.0.0.0', '10.1.2.255', '192.168.1.0', '::1', '::ffff:127.0.0.1', '0.0.0.0', 'printer.example.com', '192.168.1.50:80', '192.168.1.5\n']) {
      const res = await put(w, { connection: 'network', host, port: 9100 });
      expect(res.statusCode, host).toBe(422);
    }
    const badPort = await put(w, { connection: 'network', host: '192.168.1.50', port: 5432 });
    expect(badPort.statusCode).toBe(422);
    expect(posError(await put(w, { connection: 'network', host: '127.0.0.1' })).code).toBe('validation_error');
    void validGstin;
  });
});
