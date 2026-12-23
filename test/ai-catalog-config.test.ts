/** The server, not the app UI, decides whether "create with AI photos" skips mockup generation. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { env } from '@/config/env.js';
import { db, pool } from '@/db/client.js';
import { retailerAccounts, retailerStores } from '@/db/schema/index.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { buildApp } from '@/app.js';

let app: ReturnType<typeof buildApp>;
let token: string;
const original = env.RETAILER_SKIP_MOCKUP_GENERATION;

beforeAll(async () => {
  app = buildApp();
  await app.ready();
  const storeId = newId(IdPrefix.Store);
  const retailerId = newId(IdPrefix.Retailer);
  await db.insert(retailerStores).values({
    verifiedAt: new Date(),
    id: storeId, legalEntityId: retailerId, legalName: 'Config Store', gstin: '27AAFCK1234M1Z5',
    address: '1 Rd, Mumbai, MH', stateCode: 'MH', lat: 19.06, lng: 72.83, status: 'active', platformFeeBp: 200,
  });
  await db.insert(retailerAccounts).values({
    id: retailerId, storeId, email: `cfg+${retailerId}@test.local`, passwordHash: 'x'.repeat(20),
    legalName: 'Owner', phone: `+9193${Math.floor(10000000 + Math.random() * 89999999)}`,
  });
  token = signAccessToken({ sub: retailerId, kind: 'retailer', subRole: 'owner' as const });
});

afterAll(async () => {
  env.RETAILER_SKIP_MOCKUP_GENERATION = original;
  await app.close();
  await pool.end();
});

describe('ai-catalog-beta config', () => {
  const get = async () => {
    const res = await app.inject({
      method: 'GET', url: '/api/v1/retailer/ai-catalog-beta/config', headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.body).data;
  };

  it('generates mockups unless the server says to skip', async () => {
    env.RETAILER_SKIP_MOCKUP_GENERATION = 'false';
    expect(await get()).toEqual({ skipMockupGeneration: false });
  });

  it('reports the server-side skip switch', async () => {
    env.RETAILER_SKIP_MOCKUP_GENERATION = 'true';
    expect(await get()).toEqual({ skipMockupGeneration: true });
  });
});
