/**
 * Guest mode (retailer app try-before-signup): minting + per-IP cap, deny-by-default
 * allow-list, product cap, publish refusal, AI quotas, device-credential refresh, the login
 * claim (incl. SKU collisions), the claim's busy/blocked guards, and the abandoned sweep.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// AI generation is mocked: these tests assert quota / cap / claim behaviour, not image output.
vi.mock('@/shared/ai-catalog/generate-views.js', () => ({
  IMAGE_GEN_CONCURRENCY: 2,
  genAndUpload: vi.fn(),
  generateMockupViews: vi.fn(async () => ({
    printedUrl: null,
    views: [{ name: 'front', url: 'https://cdn.test/front.png' }],
  })),
}));
vi.mock('@/shared/ai-catalog/product-copy.js', () => ({
  generateProductCopy: vi.fn(async () => null),
}));
import { eq, sql } from 'drizzle-orm';
import { db, pool } from '@/db/client.js';
import {
  aiCatalogSubmissions,
  guestSessions,
  platformConfig,
  productChatSessions,
  productListings,
  retailerAccounts,
  retailerApplications,
  retailerStores,
  variantGroups,
  variants,
} from '@/db/schema/index.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { claimGuestWorkspace } from '@/shared/guest/claim.js';
import { isGuestAllowed } from '@/shared/guest/allow-list.js';
import { GUEST_CONFIG_KEYS } from '@/shared/guest/config.js';
import { consumeGuestQuota, readCounter, LIFETIME_DAY } from '@/shared/guest/quota.js';
import { sweepGuestWorkspaces } from '@/shared/guest/sweep.js';
import { runLifecycleSweeps } from '@/shared/orders/lifecycle-sweeps.js';
import { generateMockupViews } from '@/shared/ai-catalog/generate-views.js';
import { buildApp } from '@/app.js';
import { bearer, makeAccount, makeStore } from './helpers/retailer-fixtures.js';

type App = ReturnType<typeof buildApp>;
type InjectRes = { statusCode: number; body: string };
const json = (res: InjectRes) => JSON.parse(res.body);

let app: App;

beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await setConfig({});
  await app.close();
  await pool.end();
});
afterEach(() => setConfig({}));

/** Override guest knobs for a test (an empty object restores defaults). */
async function setConfig(over: Partial<Record<keyof typeof GUEST_CONFIG_KEYS, number | boolean>>) {
  for (const key of Object.values(GUEST_CONFIG_KEYS)) {
    await db.delete(platformConfig).where(eq(platformConfig.key, key));
  }
  for (const [field, value] of Object.entries(over)) {
    await db.insert(platformConfig).values({
      key: GUEST_CONFIG_KEYS[field as keyof typeof GUEST_CONFIG_KEYS],
      value: value as number | boolean,
    });
  }
}

async function mint() {
  // Fresh per-IP counter each time so unrelated tests never trip the mint cap.
  await db.execute(sql`DELETE FROM guest_quota_counters WHERE kind = 'mint'`);
  const res = (await app.inject({ method: 'POST', url: '/api/v1/auth/retailer/guest' })) as InjectRes;
  expect(res.statusCode).toBe(200);
  const d = json(res).data as { guestId: string; secret: string; token: string };
  return { ...d, h: bearer(d.token) };
}

const createListing = (h: Record<string, string>, name = 'Tee') =>
  app.inject({ method: 'POST', url: '/api/v1/retailer/listings', headers: h, payload: { name } }) as Promise<InjectRes>;

describe('minting', () => {
  it('creates a hidden guest account + store and returns a working token + summary', async () => {
    const g = await mint();
    const me = (await app.inject({ method: 'GET', url: '/api/v1/retailer/guest', headers: g.h })) as InjectRes;
    expect(me.statusCode).toBe(200);
    expect(json(me).data).toMatchObject({ productCount: 0, maxProducts: 5, application: null });
    const acct = await db.query.retailerAccounts.findFirst({
      where: sql`${retailerAccounts.email} = ${`guest+${g.guestId}@guest.invalid`}`,
    });
    expect(acct?.status).toBe('guest');
  });

  it('is refused when guest mode is disabled', async () => {
    await setConfig({ enabled: false });
    const res = (await app.inject({ method: 'POST', url: '/api/v1/auth/retailer/guest' })) as InjectRes;
    expect(res.statusCode).toBe(403);
    expect(json(res).error.code).toBe('guest_mode_disabled');
    const cfg = (await app.inject({ method: 'GET', url: '/api/v1/auth/retailer/guest/config' })) as InjectRes;
    expect(json(cfg).data.enabled).toBe(false);
  });

  it('caps how many guests one IP can start per day', async () => {
    await setConfig({ mintsPerIpPerDay: 1 });
    await db.execute(sql`DELETE FROM guest_quota_counters WHERE kind = 'mint'`);
    const first = (await app.inject({ method: 'POST', url: '/api/v1/auth/retailer/guest' })) as InjectRes;
    const second = (await app.inject({ method: 'POST', url: '/api/v1/auth/retailer/guest' })) as InjectRes;
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(429);
  });
});

describe('allow-list', () => {
  it('denies everything outside the draft-building surface', async () => {
    const g = await mint();
    for (const url of ['/api/v1/retailer/orders', '/api/v1/retailer/bulk-mockups', '/api/v1/retailer/me']) {
      const res = (await app.inject({ method: 'GET', url, headers: g.h })) as InjectRes;
      expect(res.statusCode, url).toBe(403);
      expect(json(res).error.code, url).toBe('guest_signup_required');
    }
  });

  it('lets a guest list its own listings', async () => {
    const g = await mint();
    const res = (await app.inject({ method: 'GET', url: '/api/v1/retailer/listings', headers: g.h })) as InjectRes;
    expect(res.statusCode).toBe(200);
  });
});

describe('allow-list: AI photo flow', () => {
  it('lets a guest generate, poll and decide a submission but never publish it', () => {
    const base = '/api/v1/retailer/ai-catalog-beta';
    expect(isGuestAllowed('POST', `${base}/submissions`)).toBe(true);
    expect(isGuestAllowed('GET', `${base}/submissions/aic_1`)).toBe(true);
    expect(isGuestAllowed('POST', `${base}/submissions/aic_1/decision`)).toBe(true);
    expect(isGuestAllowed('POST', `${base}/submissions/aic_1/publish`)).toBe(false);
    expect(isGuestAllowed('POST', `${base}/tryon`)).toBe(false);
  });
});

describe('product cap and publish', () => {
  it('refuses the product past the cap, and a delete frees a slot', async () => {
    await setConfig({ maxProducts: 2 });
    const g = await mint();
    const a = await createListing(g.h, 'A');
    const b = await createListing(g.h, 'B');
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    const c = await createListing(g.h, 'C');
    expect(c.statusCode).toBe(403);
    expect(json(c).error.code).toBe('guest_limit_reached');

    const del = (await app.inject({
      method: 'DELETE',
      url: `/api/v1/retailer/listings/${json(a).data.id}`,
      headers: g.h,
    })) as InjectRes;
    expect(del.statusCode).toBe(200);
    expect((await createListing(g.h, 'D')).statusCode).toBe(200);
  });

  it('serialises concurrent creates so the last slot is only taken once', async () => {
    await setConfig({ maxProducts: 1 });
    const g = await mint();
    const results = await Promise.all([createListing(g.h, 'X'), createListing(g.h, 'Y'), createListing(g.h, 'Z')]);
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
  });

  it('refuses to take a draft live', async () => {
    const g = await mint();
    const created = await createListing(g.h);
    const res = (await app.inject({
      method: 'PATCH',
      url: `/api/v1/retailer/listings/${json(created).data.id}`,
      headers: g.h,
      payload: { status: 'active' },
    })) as InjectRes;
    expect(res.statusCode).toBe(403);
    expect(json(res).error.code).toBe('guest_signup_required');
  });
});

describe('AI quotas', () => {
  it('spends, refuses at the limit, and refunds on release', async () => {
    await setConfig({ maxMockupRuns: 1 });
    const g = await mint();
    const principal = { sessionId: g.guestId, accountId: 'x', storeId: 'y' };
    const release = await consumeGuestQuota(principal, 'mockup');
    await expect(consumeGuestQuota(principal, 'mockup')).rejects.toMatchObject({ code: 'guest_ai_limit_reached' });
    await release();
    await expect(consumeGuestQuota(principal, 'mockup')).resolves.toBeTypeOf('function');
    expect(await readCounter(`g:${g.guestId}`, LIFETIME_DAY, 'mockup')).toBe(1);
  });

  it('enforces the platform-wide daily budget and refunds the guest slot when it blocks', async () => {
    await setConfig({ dailyMockupBudget: 0 });
    const g = await mint();
    const principal = { sessionId: g.guestId, accountId: 'x', storeId: 'y' };
    await expect(consumeGuestQuota(principal, 'mockup')).rejects.toMatchObject({ code: 'guest_ai_limit_reached' });
    expect(await readCounter(`g:${g.guestId}`, LIFETIME_DAY, 'mockup')).toBe(0);
  });

  it('is a no-op for a normal retailer', async () => {
    await expect(consumeGuestQuota(undefined, 'mockup')).resolves.toBeTypeOf('function');
  });
});

describe('device credential', () => {
  it('re-mints a token, and treats a wrong secret like an unknown guest', async () => {
    const g = await mint();
    const ok = (await app.inject({
      method: 'POST',
      url: '/api/v1/auth/retailer/guest/session',
      payload: { guestId: g.guestId, secret: g.secret },
    })) as InjectRes;
    expect(ok.statusCode).toBe(200);
    expect(json(ok).data.token).toBeTypeOf('string');

    const bad = (await app.inject({
      method: 'POST',
      url: '/api/v1/auth/retailer/guest/session',
      payload: { guestId: g.guestId, secret: 'z'.repeat(32) },
    })) as InjectRes;
    expect(bad.statusCode).toBe(404);
    expect(json(bad).error.code).toBe('guest_not_found');
  });
});

describe('claim on login', () => {
  async function seedGuestDrafts() {
    const g = await mint();
    const s = await db.query.guestSessions.findFirst({ where: eq(guestSessions.id, g.guestId) });
    const listingIds: string[] = [];
    for (const [i, sku] of ['DUP-1', 'UNIQ-2'].entries()) {
      const created = await createListing(g.h, `Draft ${i}`);
      const id = json(created).data.id as string;
      listingIds.push(id);
      const group = await db.query.variantGroups.findFirst({ where: eq(variantGroups.listingId, id) });
      await db.insert(variants).values({
        id: newId(IdPrefix.Variant),
        listingId: id,
        storeId: s!.storeId!,
        groupId: group!.id,
        sku,
        attributes: {},
        attributesLabel: 'One size',
        pricePaise: 10_000,
      });
    }
    const subId = newId('aic');
    await db.insert(aiCatalogSubmissions).values({
      id: subId, storeId: s!.storeId!, mode: 'without_model', prompt: '', referenceImageUrls: [], rawPhotos: [],
      outputUrls: ['https://cdn.test/a.png'], status: 'ready_for_review',
    } as typeof aiCatalogSubmissions.$inferInsert);
    return { g, listingIds, subId, guestStoreId: s!.storeId!, guestAccountId: s!.accountId! };
  }

  it('moves drafts into the real store keeping ids, re-keys a colliding SKU, then 410s the guest', async () => {
    const { g, listingIds, subId, guestStoreId, guestAccountId } = await seedGuestDrafts();
    const storeId = await makeStore();
    const owner = await makeAccount(storeId);
    // Real store already owns SKU DUP-1.
    const lid = newId(IdPrefix.Listing);
    await db.insert(productListings).values({ id: lid, storeId, name: 'Existing', listingPolicy: 'return', status: 'draft', variantMode: 'single' });
    const gid = newId(IdPrefix.VariantGroup);
    await db.insert(variantGroups).values({ id: gid, listingId: lid, storeId, name: 'Default', isDefault: true });
    await db.insert(variants).values({
      id: newId(IdPrefix.Variant), listingId: lid, storeId, groupId: gid, sku: 'DUP-1',
      attributes: {}, attributesLabel: 'x', pricePaise: 5_000,
    });

    const res = (await app.inject({
      method: 'POST',
      url: '/api/v1/retailer/guest/claim',
      headers: bearer(owner.token),
      payload: { guestId: g.guestId, secret: g.secret },
    })) as InjectRes;
    expect(res.statusCode).toBe(200);
    expect(json(res).data.moved).toBe(2);

    const moved = await db.query.productListings.findMany({ where: eq(productListings.storeId, storeId) });
    for (const id of listingIds) expect(moved.map((m) => m.id)).toContain(id);
    const skus = (await db.query.variants.findMany({ where: eq(variants.storeId, storeId) })).map((v) => v.sku);
    expect(new Set(skus).size).toBe(skus.length); // no duplicate within the store
    expect(skus).toContain('DUP-1');
    expect(skus).toContain('UNIQ-2');

    const sub = await db.query.aiCatalogSubmissions.findFirst({ where: eq(aiCatalogSubmissions.id, subId) });
    expect(sub?.storeId).toBe(storeId);
    expect(await db.query.retailerStores.findFirst({ where: eq(retailerStores.id, guestStoreId) })).toBeUndefined();
    expect(await db.query.retailerAccounts.findFirst({ where: eq(retailerAccounts.id, guestAccountId) })).toBeUndefined();

    const again = (await app.inject({
      method: 'POST',
      url: '/api/v1/auth/retailer/guest/session',
      payload: { guestId: g.guestId, secret: g.secret },
    })) as InjectRes;
    expect(again.statusCode).toBe(410);
    expect(json(again).error.code).toBe('guest_claimed');
    // And the guest's old token no longer resolves.
    const old = (await app.inject({ method: 'GET', url: '/api/v1/retailer/listings', headers: g.h })) as InjectRes;
    expect(old.statusCode).toBe(401);
  });

  it('will not hand products to a closed account', async () => {
    const { g } = await seedGuestDrafts();
    const storeId = await makeStore();
    const closed = await makeAccount(storeId, 'owner', 'closed');
    const res = (await app.inject({
      method: 'POST',
      url: '/api/v1/retailer/guest/claim',
      headers: bearer(closed.token),
      payload: { guestId: g.guestId, secret: g.secret },
    })) as InjectRes;
    expect(res.statusCode).toBe(409);
    expect(json(res).error.code).toBe('guest_claim_blocked');
  });

  it('rejects a wrong secret and a guest token trying to claim', async () => {
    const { g } = await seedGuestDrafts();
    const storeId = await makeStore();
    const owner = await makeAccount(storeId);
    const wrong = (await app.inject({
      method: 'POST', url: '/api/v1/retailer/guest/claim', headers: bearer(owner.token),
      payload: { guestId: g.guestId, secret: 'q'.repeat(32) },
    })) as InjectRes;
    expect(wrong.statusCode).toBe(404);
    const byGuest = (await app.inject({
      method: 'POST', url: '/api/v1/retailer/guest/claim', headers: g.h,
      payload: { guestId: g.guestId, secret: g.secret },
    })) as InjectRes;
    expect(byGuest.statusCode).toBe(403);
  });

  it('refuses while a chat turn is running (guest_busy) and moves nothing', async () => {
    const { g, guestStoreId, guestAccountId } = await seedGuestDrafts();
    await db.insert(productChatSessions).values({
      id: newId('pcs'), retailerId: guestAccountId, storeId: guestStoreId,
      turnLockedUntil: new Date(Date.now() + 60_000),
    });
    const storeId = await makeStore();
    const owner = await makeAccount(storeId);
    await expect(
      db.transaction((tx) =>
        claimGuestWorkspace(tx, { guestSessionId: g.guestId, target: { accountId: owner.id, storeId }, via: 'application' }),
      ),
    ).rejects.toMatchObject({ code: 'guest_busy' });
    expect(await db.query.productListings.findMany({ where: eq(productListings.storeId, guestStoreId) })).toHaveLength(2);
  });
});

describe('abandoned-workspace sweep', () => {
  const age = (guestId: string) =>
    db.update(guestSessions).set({ lastSeenAt: new Date(Date.now() - 90 * 86_400_000) }).where(eq(guestSessions.id, guestId));

  it('deletes idle guests but keeps one waiting on a pending application', async () => {
    const idle = await mint();
    const waiting = await mint();
    await createListing(idle.h, 'old');
    await age(idle.guestId);
    await age(waiting.guestId);
    const appId = newId('app');
    await db.insert(retailerApplications).values({
      id: appId, legalName: 'L', gstin: '27AAFCK1234M1Z5', ownerName: 'O', ownerEmail: `${appId}@t.local`,
      ownerPhone: `+91${Math.floor(6e9 + Math.random() * 3e9)}`, addressLine: '1 Road', pincode: '400001', stateCode: '27',
    } as typeof retailerApplications.$inferInsert);
    await db.update(guestSessions).set({ applicationId: appId }).where(eq(guestSessions.id, waiting.guestId));

    await sweepGuestWorkspaces(db);
    expect(await db.query.guestSessions.findFirst({ where: eq(guestSessions.id, idle.guestId) })).toBeUndefined();
    expect(await db.query.guestSessions.findFirst({ where: eq(guestSessions.id, waiting.guestId) })).toBeDefined();
  });
});

describe('catalog reads with a guest bearer', () => {
  it.each(['/catalog/categories', '/catalog/brands', '/catalog/size-scales'])(
    'GET %s is public (the wizard and chat depend on it)',
    async (path) => {
      const g = await mint();
      const res = (await app.inject({ method: 'GET', url: `/api/v1${path}`, headers: g.h })) as InjectRes;
      expect(res.statusCode, path).toBe(200);
    },
  );
});

/**
 * Every FK that would BLOCK deleting a guest store/account. Claim and sweep delete those two
 * rows, so a table here that a guest can write to, and that neither moves, would make the
 * delete fail (and the approval-time claim swallows errors, so drafts would silently never
 * move). When this list changes, decide for the new table: move it in claim.ts and delete it
 * in sweep.ts, or prove a guest can never write it.
 */
const MOVED_BY_CLAIM = [
  'ai_catalog_submissions.store_id',
  'product_chat_sessions.retailer_id',
  'product_chat_sessions.store_id',
  'product_listings.store_id',
  'variant_groups.store_id',
  'variants.store_id',
];
// The account row that lives IN the guest store; claim/sweep delete it first.
const DELETED_FIRST = ['retailer_accounts.store_id'];
// Not reachable from the guest allow-list (orders, money, POS, KYC, media, staff, ...).
const GUEST_CANNOT_WRITE = [
  'attribute_templates.owner_store_id',
  'bank_accounts.store_id',
  'billing_statements.store_id',
  'customer_issues.store_id',
  'early_disbursement_requests.store_id',
  'export_runs.store_id',
  'held_items.store_id',
  'impersonation_sessions.store_id',
  'invoices.store_id',
  'orders.store_id',
  'payout_adjustments.store_id',
  'payout_holds.store_id',
  'payout_orders.store_id',
  'payouts.store_id',
  'pos_customers.store_id',
  'pos_sales.cashier_account_id',
  'pos_sales.store_id',
  'pos_sales.voided_by_account_id',
  'post_payout_recoveries.store_id',
  'promotions.store_id',
  'refund_cash_handovers.store_id',
  'settlement_exceptions.store_id',
  'retailer_staff_invites.invited_by_account_id',
  'reverse_pickups.store_id',
  'store_media.store_id',
];

async function blockingForeignKeys() {
  const r = await db.execute(sql`
    SELECT c.conrelid::regclass::text AS tbl, a.attname AS col
    FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.contype = 'f' AND c.confdeltype IN ('a', 'r')
      AND c.confrelid IN ('retailer_stores'::regclass, 'retailer_accounts'::regclass)`);
  return (r.rows as Array<{ tbl: string; col: string }>).map((x) => `${x.tbl}.${x.col}`).sort();
}

describe('guest workspace deletion safety', () => {
  it('knows every FK that blocks deleting a guest store or account', async () => {
    expect(await blockingForeignKeys()).toEqual(
      [...MOVED_BY_CLAIM, ...DELETED_FIRST, ...GUEST_CANNOT_WRITE].sort(),
    );
  });

  /** Build a product through the REAL routes: variant + stock, a chat, an AI-photo submission. */
  async function buildWorkspace() {
    const g = await mint();
    const s = (await db.query.guestSessions.findFirst({ where: eq(guestSessions.id, g.guestId) }))!;
    const a = json(await createListing(g.h, 'Real flow A')).data.id as string;
    const put = (await app.inject({
      method: 'PUT',
      url: `/api/v1/retailer/listings/${a}/default-variant`,
      headers: g.h,
      payload: { pricePaise: 49_900, stock: 7, sku: `E2E-${g.guestId.slice(-6)}` },
    })) as InjectRes;
    expect(put.statusCode).toBe(200);
    const b = json(await createListing(g.h, 'Real flow B')).data.id as string;
    const variant = (await app.inject({
      method: 'POST',
      url: `/api/v1/retailer/listings/${b}/variants`,
      headers: g.h,
      payload: { attributes: { size: 'M' }, attributesLabel: 'M', pricePaise: 29_900, stock: 3 },
    })) as InjectRes;
    expect(variant.statusCode).toBe(200);
    const chat = (await app.inject({ method: 'POST', url: '/api/v1/retailer/product-chat/sessions', headers: g.h })) as InjectRes;
    expect(chat.statusCode).toBe(200);
    const sub = (await app.inject({
      method: 'POST',
      url: '/api/v1/retailer/ai-catalog-beta/submissions',
      headers: g.h,
      payload: { mode: 'without_model', apparelImageUrls: ['https://example.com/a.jpg'] },
    })) as InjectRes;
    expect(sub.statusCode).toBe(200);
    return { g, s, listings: [a, b] };
  }

  /** Rows (in tables a guest must never write) that reference this guest's store or account. */
  async function strayRows(storeId: string, accountId: string) {
    const stray: string[] = [];
    for (const fk of GUEST_CANNOT_WRITE) {
      const [tbl, col] = fk.split('.');
      const ref = col === 'cashier_account_id' || col === 'invited_by_account_id' ? accountId : storeId;
      const r = await db.execute(sql.raw(`SELECT count(*)::int AS n FROM ${tbl} WHERE ${col} = '${ref}'`));
      if (Number((r.rows[0] as { n: number }).n) > 0) stray.push(fk);
    }
    return stray;
  }

  it('claim moves everything built through the real routes and deletes the placeholders', async () => {
    const { g, s, listings } = await buildWorkspace();
    await runLifecycleSweeps(db); // background jobs must not attach rows to a guest store
    expect(await strayRows(s.storeId!, s.accountId!)).toEqual([]);

    const storeId = await makeStore();
    const owner = await makeAccount(storeId);
    const res = (await app.inject({
      method: 'POST', url: '/api/v1/retailer/guest/claim', headers: bearer(owner.token),
      payload: { guestId: g.guestId, secret: g.secret },
    })) as InjectRes;
    expect(res.statusCode).toBe(200);
    expect(json(res).data.moved).toBe(2);

    const moved = await db.query.productListings.findMany({ where: eq(productListings.storeId, storeId) });
    expect(moved.map((m) => m.id).sort()).toEqual([...listings].sort());
    const vs = await db.query.variants.findMany({ where: eq(variants.storeId, storeId) });
    expect(vs.reduce((n, v) => n + v.stock, 0)).toBe(10);
    expect(await db.query.productChatSessions.findMany({ where: eq(productChatSessions.storeId, storeId) })).toHaveLength(1);
    expect(await db.query.aiCatalogSubmissions.findMany({ where: eq(aiCatalogSubmissions.storeId, storeId) })).toHaveLength(1);
    expect(await db.query.retailerStores.findFirst({ where: eq(retailerStores.id, s.storeId!) })).toBeUndefined();
  });

  it('sweep deletes the same workspace without tripping a foreign key', async () => {
    const { g, s } = await buildWorkspace();
    await db.update(guestSessions).set({ lastSeenAt: new Date(Date.now() - 90 * 86_400_000) }).where(eq(guestSessions.id, g.guestId));
    await sweepGuestWorkspaces(db);
    expect(await db.query.guestSessions.findFirst({ where: eq(guestSessions.id, g.guestId) })).toBeUndefined();
    expect(await db.query.retailerStores.findFirst({ where: eq(retailerStores.id, s.storeId!) })).toBeUndefined();
    expect(await db.query.productListings.findMany({ where: eq(productListings.storeId, s.storeId!) })).toHaveLength(0);
  });
});

describe('AI-photo submission quota', () => {
  const submit = (h: Record<string, string>) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/retailer/ai-catalog-beta/submissions',
      headers: h,
      payload: { mode: 'without_model', apparelImageUrls: ['https://example.com/a.jpg'] },
    }) as Promise<InjectRes>;

  it('spends one run per submission, refunds a failed generation, and stops at the limit', async () => {
    await setConfig({ maxMockupRuns: 2 });
    const g = await mint();
    const runs = () => readCounter(`g:${g.guestId}`, LIFETIME_DAY, 'mockup');

    vi.mocked(generateMockupViews).mockRejectedValueOnce(new Error('model down'));
    expect((await submit(g.h)).statusCode).toBe(502);
    expect(await runs()).toBe(0); // refunded

    expect((await submit(g.h)).statusCode).toBe(200);
    expect((await submit(g.h)).statusCode).toBe(200);
    const third = await submit(g.h);
    expect(third.statusCode).toBe(429);
    expect(json(third).error.code).toBe('guest_ai_limit_reached');
    expect(await runs()).toBe(2);
  });

  it('still allows AI photos for an existing draft when the product cap is reached', async () => {
    await setConfig({ maxProducts: 1 });
    const g = await mint();
    expect((await createListing(g.h, 'only')).statusCode).toBe(200);
    expect((await submit(g.h)).statusCode).toBe(200);
  });
});
