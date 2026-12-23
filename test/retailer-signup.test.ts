/**
 * Phone signup (instant account + store), device sessions, the single-owner rule and the
 * tier gate that keeps an unverified store away from money routes.
 *
 * OTP uses the fake provider (a token is `fake:<phone>:<padding>`).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { db, pool } from '@/db/client.js';
import {
  adminAccounts,
  platformConfig,
  retailerAccounts,
  retailerDeviceSessions,
  retailerStores,
} from '@/db/schema/index.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { buildApp } from '@/app.js';
import { bearer, makeAccount, makeStore } from './helpers/retailer-fixtures.js';

type App = ReturnType<typeof buildApp>;
type Res = { statusCode: number; body: string };
const json = (r: Res) => JSON.parse(r.body);
const code = (r: Res) => json(r).error?.code as string | undefined;

let app: App;
let adminToken: string;
const SETTING_KEYS = ['signup_enabled', 'unverified_can_manage_staff', 'max_staff_per_store'];

beforeAll(async () => {
  app = buildApp();
  await app.ready();
  const adminId = newId(IdPrefix.Admin);
  await db.insert(adminAccounts).values({
    id: adminId,
    email: `admin+${adminId}@test.local`,
    passwordHash: 'x'.repeat(20),
    subRole: 'super_admin',
  });
  adminToken = signAccessToken({ sub: adminId, kind: 'admin', subRole: 'super_admin' });
});
afterEach(() => db.delete(platformConfig).where(inArray(platformConfig.key, SETTING_KEYS)));
afterAll(async () => {
  await app.close();
  await pool.end();
});

const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: `/api/v1${url}`, payload, headers }) as Promise<Res>;
const get = (url: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url: `/api/v1${url}`, headers }) as Promise<Res>;
const setSetting = (patch: object) =>
  app.inject({ method: 'PATCH', url: '/api/v1/admin/platform/settings', headers: bearer(adminToken), payload: patch }) as Promise<Res>;

const newPhone = () => `+9198${Math.floor(10000000 + Math.random() * 89999999)}`;
const otp = (phone: string) => ({ accessToken: `fake:${phone}:${'x'.repeat(24)}` });

/** The real two-step path: OTP login on an unknown phone, then signup with the token it hands back. */
async function signup(phone = newPhone(), body: Record<string, unknown> = {}) {
  const login = await post('/auth/retailer/otp/login', otp(phone));
  expect(login.statusCode).toBe(401);
  const signupToken = json(login).error.details.signupToken as string;
  const res = await post('/auth/retailer/signup', { signupToken, storeName: 'Asha Boutique', acceptLegal: true, ...body });
  return { phone, res };
}

describe('signup', () => {
  it('creates an owner account + onboarding store, usable immediately, with consent recorded', async () => {
    const { phone, res } = await signup();
    expect(res.statusCode).toBe(200);
    const d = json(res).data;
    expect(d.token).toBeTypeOf('string');
    expect(d.deviceSession).toMatchObject({ id: expect.any(String), secret: expect.any(String) });
    expect(d.retailer).toMatchObject({ phone, subRole: 'owner', status: 'active' });

    const store = (await db.query.retailerStores.findFirst({ where: eq(retailerStores.id, d.retailer.storeId) }))!;
    expect(store).toMatchObject({ legalName: 'Asha Boutique', status: 'onboarding', verifiedAt: null, gstin: null });
    // Defaults come from the admin settings, not hardcoded values.
    expect(store.platformFeeBp).toBe(1000);

    const me = json(await get('/retailer/me', bearer(d.token))).data;
    expect(me.tier).toBe('unverified');
    expect(me.termsAcceptanceRequired).toBe(false);
    expect(me.privacyAcceptanceRequired).toBe(false);
    expect(me.allowance.products).toEqual({ used: 0, limit: 25 });
    expect(me.verification).toMatchObject({ verified: false, status: 'pending', kind: 'initial' });
  });

  it('stores an optional pinned location', async () => {
    const { res } = await signup(newPhone(), {
      location: { lat: 22.7196, lng: 75.8577, address: '5 Rajwada, Indore', pincode: '452001', stateCode: '23' },
    });
    expect(res.statusCode).toBe(200);
    const store = (await db.query.retailerStores.findFirst({ where: eq(retailerStores.id, json(res).data.retailer.storeId) }))!;
    expect(store).toMatchObject({ address: '5 Rajwada, Indore', pincode: '452001', stateCode: '23', lat: 22.7196, lng: 75.8577 });
  });

  it('requires consent and a store name', async () => {
    const login = await post('/auth/retailer/otp/login', otp(newPhone()));
    const signupToken = json(login).error.details.signupToken as string;
    expect((await post('/auth/retailer/signup', { signupToken, storeName: 'X Store', acceptLegal: false })).statusCode).toBe(422);
    expect((await post('/auth/retailer/signup', { signupToken, storeName: 'a', acceptLegal: true })).statusCode).toBe(422);
  });

  it('rejects a made-up or wrong-kind signup token', async () => {
    expect((await post('/auth/retailer/signup', { signupToken: 'x'.repeat(40), storeName: 'Fake Store', acceptLegal: true })).statusCode).toBe(401);
    const { token } = await makeAccount(await makeStore());
    expect((await post('/auth/retailer/signup', { signupToken: token, storeName: 'Fake Store', acceptLegal: true })).statusCode).toBe(401);
  });

  it('a phone that already has an account logs in instead (and cannot sign up again)', async () => {
    const { phone, res } = await signup();
    expect(res.statusCode).toBe(200);
    const again = await post('/auth/retailer/otp/login', otp(phone));
    expect(again.statusCode).toBe(200);
    expect(json(again).data.retailer.phone).toBe(phone);

    // A token minted before the account existed cannot create a second one.
    const other = newPhone();
    const stale = json(await post('/auth/retailer/otp/login', otp(other))).error.details.signupToken as string;
    expect((await post('/auth/retailer/signup', { signupToken: stale, storeName: 'First Store', acceptLegal: true })).statusCode).toBe(200);
    const dup = await post('/auth/retailer/signup', { signupToken: stale, storeName: 'Second Store', acceptLegal: true });
    expect(dup.statusCode).toBe(409);
    expect(code(dup)).toBe('signup_identifier_taken');
  });

  it('is closed by the admin switch: no signup token is offered and a held token is refused', async () => {
    const phone = newPhone();
    const held = json(await post('/auth/retailer/otp/login', otp(phone))).error.details.signupToken as string;
    expect((await setSetting({ signup_enabled: false })).statusCode).toBe(200);

    const login = await post('/auth/retailer/otp/login', otp(newPhone()));
    expect(login.statusCode).toBe(401);
    expect(json(login).error.details?.signupToken).toBeUndefined();

    const res = await post('/auth/retailer/signup', { signupToken: held, storeName: 'Late Store', acceptLegal: true });
    expect(res.statusCode).toBe(403);
    expect(code(res)).toBe('signup_disabled');
  });
});

describe('signup upgrades a guest in place', () => {
  it('keeps the same account, store, drafts and usage', async () => {
    const mint = json((await post('/auth/retailer/guest', {})) as Res).data;
    const h = bearer(mint.token);
    const created = (await post('/retailer/listings', { name: 'Linen Shirt' }, h)) as Res;
    expect(created.statusCode).toBe(200);
    const listingId = json(created).data.id as string;
    const guestMe = (await get('/retailer/me', h)) as Res;
    expect(guestMe.statusCode).toBe(200);
    expect(json(guestMe).data.tier).toBe('guest');
    const guestAccountId = json(guestMe).data.retailer.id as string;
    const guestStoreId = json(guestMe).data.store.id as string;

    const { res } = await signup(newPhone(), { storeName: 'Upgraded Store', guest: { sessionId: mint.deviceSession.id, secret: mint.deviceSession.secret } });
    expect(res.statusCode).toBe(200);
    const d = json(res).data;
    expect(d.retailer.id).toBe(guestAccountId);
    expect(d.retailer.storeId).toBe(guestStoreId);
    expect(d.retailer.status).toBe('active');
    // The phone keeps its device session: same credential, no second login.
    expect(d.deviceSession).toEqual({ id: mint.deviceSession.id, secret: mint.deviceSession.secret });

    const store = (await db.query.retailerStores.findFirst({ where: eq(retailerStores.id, guestStoreId) }))!;
    expect(store.legalName).toBe('Upgraded Store');
    const list = json((await get('/retailer/listings', bearer(d.token))) as Res).data;
    expect(JSON.stringify(list)).toContain(listingId);
    const me = json((await get('/retailer/me', bearer(d.token))) as Res).data;
    expect(me.tier).toBe('unverified');
    expect(me.allowance.products.limit).toBe(25);
    expect(me.allowance.products.used).toBe(1);
  });
});

describe('tier gate', () => {
  it('lets an unverified store build drafts and verify, and keeps it away from selling', async () => {
    const { res } = await signup();
    const h = bearer(json(res).data.token);
    expect(((await post('/retailer/listings', { name: 'Tee' }, h)) as Res).statusCode).toBe(200);
    expect(((await get('/retailer/verification', h)) as Res).statusCode).toBe(200);
    for (const url of ['/retailer/orders', '/retailer/payouts/upcoming', '/retailer/pos/sales']) {
      const r = (await get(url, h)) as Res;
      expect(r.statusCode, url).toBe(403);
      expect(code(r), url).toBe('verification_required');
    }
  });

  it('a guest is sent to sign up for anything beyond drafts', async () => {
    const mint = json((await post('/auth/retailer/guest', {})) as Res).data;
    const r = (await get('/retailer/store/hours', bearer(mint.token))) as Res;
    expect(r.statusCode).toBe(403);
    expect(code(r)).toBe('signup_required');
  });

  it('a verified store passes (the gate is about the store, not the role)', async () => {
    const storeId = await makeStore();
    const owner = await makeAccount(storeId);
    expect(((await get('/retailer/orders', bearer(owner.token))) as Res).statusCode).toBe(200);
  });

  it('enforces the unverified product cap from the admin settings', async () => {
    expect((await setSetting({ unverified_max_products: 2 })).statusCode).toBe(200);
    try {
      const h = bearer(json((await signup()).res).data.token);
      expect(((await post('/retailer/listings', { name: 'A' }, h)) as Res).statusCode).toBe(200);
      expect(((await post('/retailer/listings', { name: 'B' }, h)) as Res).statusCode).toBe(200);
      const third = (await post('/retailer/listings', { name: 'C' }, h)) as Res;
      expect(third.statusCode).toBe(403);
      expect(code(third)).toBe('allowance_limit_reached');
      expect(json(third).error.details).toMatchObject({ tier: 'unverified', limit: 2, used: 2 });
    } finally {
      await db.delete(platformConfig).where(eq(platformConfig.key, 'unverified_max_products'));
    }
  });
});

describe('device sessions', () => {
  it('renews silently, rejects a wrong secret, and ends on logout', async () => {
    const { res } = await signup();
    const { id, secret } = json(res).data.deviceSession as { id: string; secret: string };

    const renewed = await post('/auth/retailer/session', { sessionId: id, secret });
    expect(renewed.statusCode).toBe(200);
    expect(json(renewed).data.token).toBeTypeOf('string');
    expect((await get('/retailer/me', bearer(json(renewed).data.token))).statusCode).toBe(200);

    const wrong = await post('/auth/retailer/session', { sessionId: id, secret: 'z'.repeat(32) });
    expect(wrong.statusCode).toBe(404);
    expect(code(wrong)).toBe('session_not_found');

    expect((await post('/auth/retailer/logout', { sessionId: id, secret })).statusCode).toBe(200);
    const after = await post('/auth/retailer/session', { sessionId: id, secret });
    expect(after.statusCode).toBe(410);
    expect(code(after)).toBe('session_revoked');
    expect(json(after).error.details.reason).toBe('logout');
  });

  it('a login that asks for a device session gets one; a plain login does not', async () => {
    const { phone } = await signup();
    const plain = json(await post('/auth/retailer/otp/login', otp(phone))).data;
    expect(plain.deviceSession).toBeUndefined();
    const app_ = json(await post('/auth/retailer/otp/login', { ...otp(phone), deviceSession: true })).data;
    expect(app_.deviceSession).toMatchObject({ id: expect.any(String), secret: expect.any(String) });
  });

  it('a guest who logs in to an existing account hands over the drafts and their session ends as "claimed"', async () => {
    const mint = json((await post('/auth/retailer/guest', {})) as Res).data;
    const gh = bearer(mint.token);
    await post('/retailer/listings', { name: 'Guest Draft' }, gh);

    const storeId = await makeStore();
    const owner = await makeAccount(storeId);
    const claim = (await post('/retailer/guest/claim', { sessionId: mint.deviceSession.id, secret: mint.deviceSession.secret }, bearer(owner.token))) as Res;
    expect(claim.statusCode).toBe(200);
    expect(json(claim).data.moved).toBe(1);

    const renew = await post('/auth/retailer/session', { sessionId: mint.deviceSession.id, secret: mint.deviceSession.secret });
    expect(renew.statusCode).toBe(410); // the session ended as claimed
    const row = await db.query.retailerDeviceSessions.findFirst({ where: eq(retailerDeviceSessions.id, mint.deviceSession.id) });
    expect(row?.revokedReason).toBe('claimed');
    // The guest token is dead too.
    expect(((await get('/retailer/listings', gh)) as Res).statusCode).toBe(401);
  });

  it('a wrong secret cannot claim, and a guest token cannot claim', async () => {
    const mint = json((await post('/auth/retailer/guest', {})) as Res).data;
    const owner = await makeAccount(await makeStore());
    const wrong = (await post('/retailer/guest/claim', { sessionId: mint.deviceSession.id, secret: 'q'.repeat(32) }, bearer(owner.token))) as Res;
    expect(wrong.statusCode).toBe(404);
    const byGuest = (await post('/retailer/guest/claim', { sessionId: mint.deviceSession.id, secret: mint.deviceSession.secret }, bearer(mint.token))) as Res;
    expect(byGuest.statusCode).toBe(403);
  });
});

describe('single owner', () => {
  it('the database allows exactly one owner per store', async () => {
    const storeId = await makeStore();
    await makeAccount(storeId, 'owner');
    await expect(makeAccount(storeId, 'owner')).rejects.toMatchObject({ code: '23505' });
  });

  it('staff can only be manager or staff, never made owner', async () => {
    const storeId = await makeStore();
    const owner = await makeAccount(storeId, 'owner');
    const manager = await makeAccount(storeId, 'manager');
    const res = (await app.inject({
      method: 'PATCH', url: `/api/v1/retailer/staff/${manager.id}`, headers: bearer(owner.token), payload: { subRole: 'owner' },
    })) as Res;
    expect(res.statusCode).toBe(422);
    const create = (await post('/retailer/staff/create', { legalName: 'N', email: `n${Date.now()}@t.local`, password: 'secret12', subRole: 'owner' }, bearer(owner.token))) as Res;
    expect(create.statusCode).toBe(422);
  });

  it('admin can transfer ownership; the old owner becomes a manager', async () => {
    const storeId = await makeStore();
    const owner = await makeAccount(storeId, 'owner');
    const manager = await makeAccount(storeId, 'manager');
    const res = (await app.inject({
      method: 'POST', url: `/api/v1/admin/retailers/${owner.id}/staff/${manager.id}/make-owner`, headers: bearer(adminToken), payload: {},
    })) as Res;
    expect(res.statusCode).toBe(200);
    const rows = await db.query.retailerAccounts.findMany({ where: eq(retailerAccounts.storeId, storeId) });
    expect(rows.find((r) => r.id === manager.id)!.subRole).toBe('owner');
    expect(rows.find((r) => r.id === owner.id)!.subRole).toBe('manager');
    // Making an existing owner the owner again, or someone from another store, is refused.
    const again = (await app.inject({ method: 'POST', url: `/api/v1/admin/retailers/${owner.id}/staff/${manager.id}/make-owner`, headers: bearer(adminToken), payload: {} })) as Res;
    expect(again.statusCode).toBe(409);
    const stranger = await makeAccount(await makeStore(), 'owner');
    const cross = (await app.inject({ method: 'POST', url: `/api/v1/admin/retailers/${owner.id}/staff/${stranger.id}/make-owner`, headers: bearer(adminToken), payload: {} })) as Res;
    expect(cross.statusCode).toBe(404);
  });

  it('the owner cannot be deactivated or re-roled by their own team', async () => {
    const storeId = await makeStore();
    const owner = await makeAccount(storeId, 'owner');
    const manager = await makeAccount(storeId, 'manager');
    const res = (await app.inject({ method: 'POST', url: `/api/v1/retailer/staff/deactivate/${owner.id}`, headers: bearer(manager.token), payload: {} })) as Res;
    expect([403, 409]).toContain(res.statusCode);
    expect((await db.query.retailerAccounts.findFirst({ where: eq(retailerAccounts.id, owner.id) }))!.status).toBe('active');
  });
});

describe('team limits from admin settings', () => {
  const addStaff = (token: string) =>
    post('/retailer/staff/create', { legalName: 'Helper', email: `h${Math.random().toString(36).slice(2)}@t.local`, password: 'secret12', subRole: 'staff' }, bearer(token)) as Promise<Res>;

  it('an unverified store cannot add staff until the admin allows it', async () => {
    const h = json((await signup()).res).data;
    const blocked = await addStaff(h.token);
    expect(blocked.statusCode).toBe(403);
    expect(code(blocked)).toBe('verification_required');
    expect((await setSetting({ unverified_can_manage_staff: true })).statusCode).toBe(200);
    expect((await addStaff(h.token)).statusCode).toBe(200);
  });

  it('a verified store stops at the per-store cap', async () => {
    expect((await setSetting({ max_staff_per_store: 2 })).statusCode).toBe(200);
    const storeId = await makeStore();
    const owner = await makeAccount(storeId, 'owner');
    expect((await addStaff(owner.token)).statusCode).toBe(200);
    const over = await addStaff(owner.token);
    expect(over.statusCode).toBe(409);
  });
});
