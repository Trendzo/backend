/**
 * Website Contact / Store-partner forms: public submit -> admin queue.
 *   - unauthenticated POST files an inquiry (extras kept, unknown keys dropped)
 *   - validation rejects bad email / unknown kind; the honeypot stores nothing
 *   - one IP is capped per hour
 *   - admin list/filter/search/count + status update; non-admin tokens are refused
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, pool } from '@/db/client.js';
import { adminAccounts, websiteInquiries } from '@/db/schema/index.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { buildApp } from '@/app.js';

type App = ReturnType<typeof buildApp>;
const auth = (t: string) => ({ authorization: `Bearer ${t}` });

let app: App;
let adminToken: string;

const submit = (payload: unknown, remoteAddress = '10.0.0.1') =>
  app.inject({ method: 'POST', url: '/api/v1/public/inquiries', payload, remoteAddress });

beforeAll(async () => {
  app = buildApp();
  await app.ready();
  await db.delete(websiteInquiries);
  const adminId = newId(IdPrefix.Admin);
  await db.insert(adminAccounts).values({
    id: adminId,
    email: `admin+${adminId}@test.local`,
    passwordHash: 'x'.repeat(20),
    subRole: 'super_admin',
  });
  adminToken = signAccessToken({ sub: adminId, kind: 'admin', subRole: 'super_admin' });
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('website inquiries', () => {
  it('accepts a store-partner application without auth and keeps only known extras', async () => {
    const res = await submit({
      kind: 'store_partner',
      name: 'Asha',
      email: 'asha@example.com',
      phone: '9999999999',
      message: 'Please call me',
      details: { store: 'Asha Fashions', area: 'Vijay Nagar', sells: 'Kurtas', evil: 'x' },
    });
    expect(res.statusCode).toBe(201);
    const [row] = await db.select().from(websiteInquiries);
    expect(row?.status).toBe('new');
    expect(row?.details).toEqual({ store: 'Asha Fashions', area: 'Vijay Nagar', sells: 'Kurtas' });
  });

  it('rejects a bad email and an unknown kind', async () => {
    expect((await submit({ kind: 'contact', name: 'A', email: 'nope', message: 'hi' })).statusCode).toBe(422);
    expect((await submit({ kind: 'hack', name: 'A', email: 'a@b.co', message: 'hi' })).statusCode).toBe(422);
  });

  it('stores nothing when the honeypot is filled', async () => {
    const before = (await db.select().from(websiteInquiries)).length;
    const res = await submit({ kind: 'contact', name: 'Bot', email: 'bot@x.co', message: 'spam', website: 'http://x' });
    expect(res.statusCode).toBe(201);
    expect((await db.select().from(websiteInquiries)).length).toBe(before);
  });

  it('caps one IP per hour', async () => {
    const ok = { kind: 'contact', name: 'Rate', email: 'rate@example.com', message: 'hello' };
    let last = 201;
    for (let i = 0; i < 10; i++) last = (await submit(ok, '10.9.9.9')).statusCode;
    expect(last).toBe(429);
  });

  it('lets an admin list, filter, search, count and update; refuses non-admins', async () => {
    const list = await app.inject({ method: 'GET', url: '/api/v1/admin/inquiries?kind=store_partner&q=asha', headers: auth(adminToken) });
    expect(list.statusCode).toBe(200);
    const { items, counts } = JSON.parse(list.body).data;
    expect(items).toHaveLength(1);
    expect(items[0].ipHash).toBeUndefined();
    expect(counts.new).toBeGreaterThanOrEqual(1);

    const count = await app.inject({ method: 'GET', url: '/api/v1/admin/inquiries/new-count', headers: auth(adminToken) });
    expect(JSON.parse(count.body).data.new).toBeGreaterThanOrEqual(1);

    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/inquiries/${items[0].id}`,
      headers: auth(adminToken),
      payload: { status: 'resolved', adminNote: 'Called back' },
    });
    expect(patch.statusCode).toBe(200);
    expect(JSON.parse(patch.body).data).toMatchObject({ status: 'resolved', adminNote: 'Called back' });

    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/inquiries' })).statusCode).toBe(401);
    const retailer = signAccessToken({ sub: 'ret_x', kind: 'retailer', subRole: 'owner' as const });
    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/inquiries', headers: auth(retailer) })).statusCode).toBe(403);
  });
});
