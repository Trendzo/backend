/**
 * Route inventory for the retailer tier gate. Every retailer route is classified by
 * shared/allowance/route-policy.ts and FAILS CLOSED (a route nobody listed needs a verified
 * store). This test pins every route that is open to a guest or unverified store, so
 * widening access (a new route that happens to match an open prefix, or a new open prefix)
 * is always a visible, deliberate diff, and asserts the money surfaces are never open.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '@/db/client.js';
import { buildApp } from '@/app.js';
import { minTierFor } from '@/shared/allowance/route-policy.js';

type Route = { method: string; url: string };
let app: ReturnType<typeof buildApp>;
const routes: Route[] = [];

beforeAll(async () => {
  app = buildApp();
  // Registered before the plugins load, so it sees every route.
  app.addHook('onRoute', (r) => {
    for (const method of [r.method].flat()) {
      if (method !== 'HEAD' && method !== 'OPTIONS') routes.push({ method, url: r.url });
    }
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

const retailerRoutes = () =>
  routes.filter((r) => r.url.startsWith('/api/v1/retailer') || r.url === '/api/v1/uploads' || r.url === '/api/v1/uploads/');

describe('retailer route tier policy', () => {
  it('finds the retailer routes (the hook saw the app)', () => {
    expect(retailerRoutes().length).toBeGreaterThan(100);
  });

  it('pins every route open to a guest or unverified store', () => {
    const open = retailerRoutes()
      .map((r) => ({ ...r, tier: minTierFor(r.method, r.url) }))
      .filter((r) => r.tier !== 'verified')
      .map((r) => `${r.tier.padEnd(10)} ${r.method.padEnd(6)} ${r.url.replace('/api/v1', '')}`)
      .sort();
    expect(open).toMatchSnapshot();
  });

  it('keeps money, orders, POS, payouts and other selling surfaces verified-only', () => {
    const sacred = [
      '/retailer/orders', '/retailer/pos', '/retailer/payouts', '/retailer/returns', '/retailer/coupons',
      '/retailer/offers', '/retailer/bulk-mockups', '/retailer/billing', '/retailer/inventory', '/retailer/analytics',
      '/retailer/finance',
    ];
    const leaked = retailerRoutes().filter(
      (r) => sacred.some((p) => r.url.replace('/api/v1', '').startsWith(p)) && minTierFor(r.method, r.url) !== 'verified',
    );
    expect(leaked).toEqual([]);
  });

  it('never opens publishing to a guest or unverified store', () => {
    expect(minTierFor('POST', '/api/v1/retailer/ai-catalog-beta/submissions/aic_1/publish')).toBe('verified');
    expect(minTierFor('POST', '/api/v1/retailer/ai-catalog-beta/submissions/aic_1/decision')).toBe('guest');
  });

  it('fails closed for a route nobody classified', () => {
    expect(minTierFor('GET', '/api/v1/retailer/a-route-added-next-year')).toBe('verified');
  });
});
