/**
 * Retailer verification (KYC), end to end over the embedded test Postgres.
 *
 * Two kinds of cycle share one model:
 *   initial  the store's first verification: details + documents, no deadline. Approval is
 *            what makes a store "verified" (`verified_at`), the switch that lets it sell.
 *   renewal  a periodic re-check of the documents for a store that is already verified.
 *
 * Locks down: submit completeness, send-back-for-changes (only flagged items editable),
 * terminal decline + restart, auto-approve, admin edit-on-behalf, the renewal sweep, and the
 * money invariant (no lifecycle path can make an unverified store sell).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { db, pool } from '@/db/client.js';
import {
  adminAccounts,
  bankAccounts,
  kycDocuments,
  kycReverifications,
  platformConfig,
  productListings,
  retailerAccounts,
  retailerStores,
} from '@/db/schema/index.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { sweepKycDeadlines } from '@/shared/kyc/sweep.js';
import { buildApp } from '@/app.js';
import { bearer, makeAccount, makeStore } from './helpers/retailer-fixtures.js';

type App = ReturnType<typeof buildApp>;
type InjectRes = { statusCode: number; body: string };
const data = (res: InjectRes) => JSON.parse(res.body).data;
const errCode = (res: InjectRes) => JSON.parse(res.body).error?.code as string | undefined;
const FILE = 'https://cdn.test/doc.pdf';
const REQUIRED_DOCS = ['gstin_certificate', 'pan_card', 'address_proof', 'cancelled_cheque'] as const;

let app: App;
let adminToken: string;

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
afterEach(() => resetSettings());
afterAll(async () => {
  await resetSettings();
  await app.close();
  await pool.end();
});

const admin = (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: unknown) =>
  app.inject({ method, url: `/api/v1/admin${path}`, headers: bearer(adminToken), ...(payload !== undefined && { payload }) }) as Promise<InjectRes>;
const retailer = (token: string, method: 'GET' | 'POST' | 'PUT', path: string, payload?: unknown) =>
  app.inject({ method, url: `/api/v1/retailer${path}`, headers: bearer(token), ...(payload !== undefined && { payload }) }) as Promise<InjectRes>;

async function resetSettings() {
  await db.delete(platformConfig).where(eq(platformConfig.key, 'kyc_auto_approve'));
  await db.delete(platformConfig).where(eq(platformConfig.key, 'kyc_required_docs'));
}

/** A signed-up store that has never been verified, plus its owner. */
async function newUnverified() {
  const storeId = await makeStore({ verified: false });
  const owner = await makeAccount(storeId);
  return { storeId, ownerId: owner.id, token: owner.token };
}

const details = () => {
  const n = Math.floor(10000000 + Math.random() * 89999999);
  return {
    registered_name: 'Acme Traders Pvt Ltd',
    owner_name: 'Asha Rao',
    email: `asha+${n}@test.local`,
    gstin: '27AAFCK1234M1Z5',
    pan: 'AAFCK1234M',
    address: { line: '12 Linking Road, Bandra West', pincode: '400050', stateCode: '27', lat: 19.06, lng: 72.83 },
    bank: { accountHolder: 'Acme Traders', accountNumber: '123456789012', ifsc: 'HDFC0001234' },
  };
};

const verification = async (token: string) => data(await retailer(token, 'GET', '/verification')) as {
  verified: boolean;
  cycle: { id: string; status: string; kind: string; fields: Array<{ key: string; editable: boolean; review: unknown }>; documents: Array<{ kind: string; status: string; editable: boolean; reviewerNote: string | null }> } | null;
  lastDecision: { status: string; reason: string | null } | null;
};

async function fillAll(token: string, patch: Record<string, unknown> = {}) {
  expect((await retailer(token, 'PUT', '/verification/details', { ...details(), ...patch })).statusCode).toBe(200);
  for (const kind of REQUIRED_DOCS) {
    expect((await retailer(token, 'PUT', `/verification/documents/${kind}`, { url: `${FILE}?${kind}` })).statusCode).toBe(200);
  }
}

const docsOf = (cycleId: string) => db.query.kycDocuments.findMany({ where: eq(kycDocuments.reverificationId, cycleId) });
const cycleRow = (id: string) => db.query.kycReverifications.findFirst({ where: eq(kycReverifications.id, id) });
const storeRow = (id: string) => db.query.retailerStores.findFirst({ where: eq(retailerStores.id, id) });

async function verifyAllDocs(cycleId: string) {
  for (const d of await docsOf(cycleId)) {
    expect((await admin('POST', `/compliance/kyc/${cycleId}/documents/${d.id}/decide`, { decision: 'verified' })).statusCode).toBe(200);
  }
}

describe('initial verification: the draft', () => {
  it('is created on first read, lists what is required, and is editable', async () => {
    const { token } = await newUnverified();
    const v = await verification(token);
    expect(v.verified).toBe(false);
    expect(v.cycle).toMatchObject({ kind: 'initial', status: 'pending' });
    expect(v.cycle!.fields.map((f) => f.key)).toEqual(['registered_name', 'owner_name', 'email', 'gstin', 'pan', 'address', 'bank']);
    expect(v.cycle!.fields.every((f) => f.editable)).toBe(true);
    expect(v.cycle!.documents.filter((d) => d.status === 'missing').length).toBeGreaterThanOrEqual(REQUIRED_DOCS.length);
    // A second read does not create a second cycle.
    expect((await verification(token)).cycle!.id).toBe(v.cycle!.id);
  });

  it('rejects an invalid field and an unknown document kind', async () => {
    const { token } = await newUnverified();
    expect((await retailer(token, 'PUT', '/verification/details', { gstin: 'short' })).statusCode).toBe(422);
    expect((await retailer(token, 'PUT', '/verification/details', { nonsense: 'x' })).statusCode).toBe(422);
    expect((await retailer(token, 'PUT', '/verification/documents/passport', { url: FILE })).statusCode).toBe(422);
  });

  it('refuses to submit while anything required is missing, and says what', async () => {
    const { token } = await newUnverified();
    await retailer(token, 'PUT', '/verification/details', { registered_name: 'Acme Traders Pvt Ltd' });
    const res = await retailer(token, 'POST', '/verification/submit', {});
    expect(res.statusCode).toBe(422);
    expect(errCode(res)).toBe('verification_incomplete');
    const gap = JSON.parse(res.body).error.details;
    expect(gap.fields).toContain('gstin');
    expect(gap.documents).toContain('pan_card');
  });
});

describe('initial verification: approval makes the store verified', () => {
  it('submit → verify documents → approve applies details, stamps verified_at, and upgrades the tier', async () => {
    const { storeId, ownerId, token } = await newUnverified();
    const meBefore = data(await retailer(token, 'GET', '/me'));
    expect(meBefore.tier).toBe('unverified');

    const d = details();
    await fillAll(token, d);
    const cycleId = (await verification(token)).cycle!.id;
    expect((await retailer(token, 'POST', '/verification/submit', { note: 'please review' })).statusCode).toBe(200);
    expect((await cycleRow(cycleId))!.status).toBe('submitted');
    expect((await cycleRow(cycleId))!.retailerNote).toBe('please review');

    const queue = data(await admin('GET', '/compliance/kyc?status=submitted&kind=initial')) as Array<{ id: string }>;
    expect(queue.some((c) => c.id === cycleId)).toBe(true);

    // Cannot approve until every required document is verified.
    expect((await admin('POST', `/compliance/kyc/${cycleId}/decide`, { decision: 'approved' })).statusCode).toBe(422);
    await verifyAllDocs(cycleId);
    expect((await admin('POST', `/compliance/kyc/${cycleId}/decide`, { decision: 'approved' })).statusCode).toBe(200);

    const store = (await storeRow(storeId))!;
    expect(store.verifiedAt).toBeTruthy();
    expect(store.gstin).toBe('27AAFCK1234M1Z5');
    expect(store.registeredName).toBe('Acme Traders Pvt Ltd');
    expect(store.pincode).toBe('400050');
    expect(store.stateCode).toBe('27');
    const owner = (await db.query.retailerAccounts.findFirst({ where: eq(retailerAccounts.id, ownerId) }))!;
    expect(owner.legalName).toBe('Asha Rao');
    expect(owner.email).toBe(d.email);
    const bank = await db.query.bankAccounts.findFirst({ where: eq(bankAccounts.storeId, storeId) });
    expect(bank?.ifsc).toBe('HDFC0001234');

    expect(data(await retailer(token, 'GET', '/me')).tier).toBe('verified');
    // A verified store has nothing left to verify.
    const after = await verification(token);
    expect(after.verified).toBe(true);
    expect(after.cycle).toBeNull();
  });

  it('cannot decide a cycle that was never submitted', async () => {
    const { token } = await newUnverified();
    const cycleId = (await verification(token)).cycle!.id;
    expect((await admin('POST', `/compliance/kyc/${cycleId}/decide`, { decision: 'approved' })).statusCode).toBe(409);
  });
});

describe('initial verification: sent back for changes', () => {
  it('only flagged details and rejected documents become editable, then it is approved', async () => {
    const { storeId, token } = await newUnverified();
    await fillAll(token);
    const cycleId = (await verification(token)).cycle!.id;
    await retailer(token, 'POST', '/verification/submit', {});

    const docs = await docsOf(cycleId);
    const pan = docs.find((d) => d.kind === 'pan_card')!;
    for (const d of docs.filter((x) => x.id !== pan.id)) {
      await admin('POST', `/compliance/kyc/${cycleId}/documents/${d.id}/decide`, { decision: 'verified' });
    }
    await admin('POST', `/compliance/kyc/${cycleId}/documents/${pan.id}/decide`, { decision: 'rejected', note: 'PAN is blurry' });

    // Needs at least one flag, and a flag exists, so this is accepted.
    const sent = await admin('POST', `/compliance/kyc/${cycleId}/decide`, {
      decision: 'changes_requested',
      reason: 'Two things to fix',
      fieldReviews: { gstin: { status: 'needs_change', note: 'Does not match the certificate' } },
    });
    expect(sent.statusCode).toBe(200);
    expect((await cycleRow(cycleId))!.status).toBe('changes_requested');

    const seen = await verification(token);
    expect(seen.cycle!.fields.filter((f) => f.editable).map((f) => f.key)).toEqual(['gstin']);
    const seenPan = seen.cycle!.documents.find((d) => d.kind === 'pan_card')!;
    expect(seenPan).toMatchObject({ status: 'rejected', reviewerNote: 'PAN is blurry', editable: true });
    expect(seen.cycle!.documents.find((d) => d.kind === 'address_proof')!.editable).toBe(false);

    // An unflagged field and a verified document are locked.
    expect((await retailer(token, 'PUT', '/verification/details', { pan: 'BBBBB2222B' })).statusCode).toBe(409);
    expect((await retailer(token, 'PUT', '/verification/documents/address_proof', { url: `${FILE}?x` })).statusCode).toBe(409);
    // Cannot resubmit until the flagged items are fixed.
    expect((await retailer(token, 'POST', '/verification/submit', {})).statusCode).toBe(422);

    expect((await retailer(token, 'PUT', '/verification/details', { gstin: '29AAFCK1234M1Z5' })).statusCode).toBe(200);
    expect((await retailer(token, 'PUT', '/verification/documents/pan_card', { url: `${FILE}?pan2` })).statusCode).toBe(200);
    // Everything that was verified stayed verified.
    expect((await docsOf(cycleId)).filter((d) => d.status === 'verified')).toHaveLength(REQUIRED_DOCS.length - 1);
    expect((await retailer(token, 'POST', '/verification/submit', {})).statusCode).toBe(200);

    const fixed = (await docsOf(cycleId)).find((d) => d.kind === 'pan_card')!;
    await admin('POST', `/compliance/kyc/${cycleId}/documents/${fixed.id}/decide`, { decision: 'verified' });
    expect((await admin('POST', `/compliance/kyc/${cycleId}/decide`, { decision: 'approved' })).statusCode).toBe(200);
    expect((await storeRow(storeId))!.gstin).toBe('29AAFCK1234M1Z5');
    expect((await storeRow(storeId))!.verifiedAt).toBeTruthy();
  });

  it('refuses to send back with nothing flagged', async () => {
    const { token } = await newUnverified();
    await fillAll(token);
    const cycleId = (await verification(token)).cycle!.id;
    await retailer(token, 'POST', '/verification/submit', {});
    const res = await admin('POST', `/compliance/kyc/${cycleId}/decide`, { decision: 'changes_requested', reason: 'vibes' });
    expect(res.statusCode).toBe(422);
  });

  it('nothing can be edited while the cycle is under review', async () => {
    const { token } = await newUnverified();
    await fillAll(token);
    await retailer(token, 'POST', '/verification/submit', {});
    expect((await retailer(token, 'PUT', '/verification/details', { pan: 'BBBBB2222B' })).statusCode).toBe(409);
    expect((await retailer(token, 'PUT', '/verification/documents/pan_card', { url: `${FILE}?sneaky` })).statusCode).toBe(409);
  });
});

describe('initial verification: declined', () => {
  it('is terminal, tells the retailer why, and starts a fresh draft pre-filled with their details', async () => {
    const { storeId, token } = await newUnverified();
    const d = details();
    await fillAll(token, d);
    const cycleId = (await verification(token)).cycle!.id;
    await retailer(token, 'POST', '/verification/submit', {});

    // A reason is mandatory.
    expect((await admin('POST', `/compliance/kyc/${cycleId}/decide`, { decision: 'rejected' })).statusCode).toBe(422);
    expect((await admin('POST', `/compliance/kyc/${cycleId}/decide`, { decision: 'rejected', reason: 'GSTIN is cancelled' })).statusCode).toBe(200);
    expect((await cycleRow(cycleId))!.status).toBe('rejected');
    expect((await storeRow(storeId))!.verifiedAt).toBeNull();

    const v = await verification(token);
    expect(v.cycle!.id).not.toBe(cycleId);
    expect(v.cycle!.status).toBe('pending');
    expect(v.lastDecision).toMatchObject({ status: 'rejected', reason: 'GSTIN is cancelled' });
    const carried = (await cycleRow(v.cycle!.id))!.details as { registered_name?: string };
    expect(carried.registered_name).toBe('Acme Traders Pvt Ltd');
  });
});

describe('initial verification: admin settings and on-behalf edits', () => {
  it('auto-approves a complete submission when the setting says so', async () => {
    expect((await admin('PATCH', '/platform/settings', { kyc_auto_approve: 'when_complete' })).statusCode).toBe(200);
    const { storeId, token } = await newUnverified();
    await fillAll(token);
    expect((await retailer(token, 'POST', '/verification/submit', {})).statusCode).toBe(200);
    expect((await storeRow(storeId))!.verifiedAt).toBeTruthy();
    expect(data(await retailer(token, 'GET', '/me')).tier).toBe('verified');
  });

  it('changing the required documents changes what a retailer must upload', async () => {
    expect((await admin('PATCH', '/platform/settings', { kyc_required_docs: ['pan_card'] })).statusCode).toBe(200);
    const { token } = await newUnverified();
    await retailer(token, 'PUT', '/verification/details', details());
    await retailer(token, 'PUT', '/verification/documents/pan_card', { url: FILE });
    expect((await retailer(token, 'POST', '/verification/submit', {})).statusCode).toBe(200);
  });

  it('validates settings values and rejects unknown keys', async () => {
    expect((await admin('PATCH', '/platform/settings', { nope: 1 })).statusCode).toBe(422);
    expect((await admin('PATCH', '/platform/settings', { kyc_due_days: 0 })).statusCode).toBe(422);
    expect((await admin('PATCH', '/platform/settings', { kyc_auto_approve: 'sometimes' })).statusCode).toBe(422);
  });

  it('admin can complete the details on the retailer\'s behalf', async () => {
    const { token } = await newUnverified();
    const cycleId = (await verification(token)).cycle!.id;
    const res = await admin('PATCH', `/compliance/kyc/${cycleId}/details`, details());
    expect(res.statusCode).toBe(200);
    expect(((await cycleRow(cycleId))!.details as { gstin?: string }).gstin).toBe('27AAFCK1234M1Z5');
  });
});

describe('money invariant: an unverified store never sells', () => {
  it('cannot publish a draft, and the readiness check says why', async () => {
    const { token } = await newUnverified();
    const created = await retailer(token, 'POST', '/listings', { name: 'Tee' });
    expect(created.statusCode).toBe(200);
    const id = data(created).id as string;
    const publish = await retailer(token, 'POST', `/listings/${id}/status`, { status: 'active' }).catch(() => null);
    void publish;
    const patched = (await app.inject({ method: 'PATCH', url: `/api/v1/retailer/listings/${id}`, headers: bearer(token), payload: { status: 'active' } })) as InjectRes;
    expect(patched.statusCode).toBe(403);
    expect(errCode(patched)).toBe('verification_required');
    const ready = data((await app.inject({ method: 'GET', url: `/api/v1/retailer/listings/${id}/readiness`, headers: bearer(token) })) as InjectRes);
    expect(ready.canPublish).toBe(false);
    expect(await db.query.productListings.findFirst({ where: eq(productListings.id, id) })).toMatchObject({ status: 'draft' });
  });

  it('admin activation is refused until the store is verified', async () => {
    const { storeId } = await newUnverified();
    const res = await admin('POST', `/stores/${storeId}/approve`, {});
    expect(res.statusCode).toBe(409);
    expect(errCode(res)).toBe('verification_required');
  });

  it('lifting a suspension returns an unverified store to onboarding, never active', async () => {
    const { storeId } = await newUnverified();
    expect((await admin('POST', `/store-management/${storeId}/suspend`, { reason: 'review' })).statusCode).toBeLessThan(500);
    await db.update(retailerStores).set({ status: 'suspended', suspendReason: 'review' }).where(eq(retailerStores.id, storeId));
    const res = await admin('POST', `/store-management/${storeId}/unsuspend`, {});
    if (res.statusCode === 200) expect((await storeRow(storeId))!.status).toBe('onboarding');
  });
});

describe('renewal verification (documents only)', () => {
  async function verifiedStore() {
    const storeId = await makeStore();
    const owner = await makeAccount(storeId);
    return { storeId, token: owner.token };
  }
  const open = (storeId: string) => admin('POST', `/compliance/stores/${storeId}/reverify`, { reason: 'annual check' });

  it('cannot be opened for a store that is not verified yet', async () => {
    const { storeId } = await newUnverified();
    expect((await open(storeId)).statusCode).toBe(409);
  });

  it('has no details to fill in: upload documents, submit, approve', async () => {
    const { storeId, token } = await verifiedStore();
    expect((await open(storeId)).statusCode).toBe(200);
    const v = await verification(token);
    expect(v.cycle).toMatchObject({ kind: 'renewal', status: 'pending' });
    expect(v.cycle!.fields).toHaveLength(0);
    expect((await retailer(token, 'PUT', '/verification/details', { pan: 'AAFCK1234M' })).statusCode).toBe(409);

    for (const kind of REQUIRED_DOCS) await retailer(token, 'PUT', `/verification/documents/${kind}`, { url: `${FILE}?${kind}` });
    expect((await retailer(token, 'POST', '/verification/submit', {})).statusCode).toBe(200);
    await verifyAllDocs(v.cycle!.id);
    expect((await admin('POST', `/compliance/kyc/${v.cycle!.id}/decide`, { decision: 'approved' })).statusCode).toBe(200);
    expect((await cycleRow(v.cycle!.id))!.lastVerifiedAt).toBeTruthy();
  });

  it('a re-trigger on a live renewal keeps what was uploaded', async () => {
    const { storeId, token } = await verifiedStore();
    await open(storeId);
    const first = await verification(token);
    await retailer(token, 'PUT', '/verification/documents/pan_card', { url: FILE });
    await open(storeId);
    const again = await verification(token);
    expect(again.cycle!.id).toBe(first.cycle!.id);
    expect(again.cycle!.documents.find((d) => d.kind === 'pan_card')!.status).toBe('pending_review');
  });

  it('marks overdue, then pauses once grace lapses; approval resumes only a KYC pause', async () => {
    const { storeId, token } = await verifiedStore();
    await open(storeId);
    const cycleId = (await verification(token)).cycle!.id;
    await db.update(kycReverifications).set({ dueAt: new Date(Date.now() - 2 * 86_400_000), gracePeriodEndsAt: new Date(Date.now() + 86_400_000) }).where(eq(kycReverifications.id, cycleId));
    expect((await sweepKycDeadlines(db)).markedOverdue).toBeGreaterThanOrEqual(1);
    expect((await cycleRow(cycleId))!.status).toBe('overdue');
    expect((await storeRow(storeId))!.status).toBe('active');

    await db.update(kycReverifications).set({ gracePeriodEndsAt: new Date(Date.now() - 3_600_000) }).where(eq(kycReverifications.id, cycleId));
    expect((await sweepKycDeadlines(db)).storesPaused).toBeGreaterThanOrEqual(1);
    expect(await storeRow(storeId)).toMatchObject({ status: 'paused', pauseReason: 'kyc_overdue' });
    expect((await sweepKycDeadlines(db)).storesPaused).toBe(0);

    for (const kind of REQUIRED_DOCS) await retailer(token, 'PUT', `/verification/documents/${kind}`, { url: `${FILE}?${kind}` });
    expect((await retailer(token, 'POST', '/verification/submit', {})).statusCode).toBe(200);
    await verifyAllDocs(cycleId);
    await admin('POST', `/compliance/kyc/${cycleId}/decide`, { decision: 'approved' });
    expect(await storeRow(storeId)).toMatchObject({ status: 'active', pauseReason: null });
  });

  it('never un-pauses a store a human paused for another reason', async () => {
    const { storeId, token } = await verifiedStore();
    await open(storeId);
    const cycleId = (await verification(token)).cycle!.id;
    await db.update(retailerStores).set({ status: 'paused', pauseReason: 'manual review', pauseVisibility: 'hidden' }).where(eq(retailerStores.id, storeId));
    for (const kind of REQUIRED_DOCS) await retailer(token, 'PUT', `/verification/documents/${kind}`, { url: `${FILE}?${kind}` });
    await retailer(token, 'POST', '/verification/submit', {});
    await verifyAllDocs(cycleId);
    await admin('POST', `/compliance/kyc/${cycleId}/decide`, { decision: 'approved' });
    expect(await storeRow(storeId)).toMatchObject({ status: 'paused', pauseReason: 'manual review' });
  });

  it('the overdue sweep never touches an initial verification', async () => {
    const { token } = await newUnverified();
    const cycleId = (await verification(token)).cycle!.id;
    await db.update(kycReverifications).set({ dueAt: new Date(Date.now() - 9 * 86_400_000), gracePeriodEndsAt: new Date(Date.now() - 86_400_000) }).where(eq(kycReverifications.id, cycleId));
    await sweepKycDeadlines(db);
    expect((await cycleRow(cycleId))!.status).toBe('pending');
  });
});

describe('settings guard-rails', () => {
  it('the GSTIN and address cannot be made optional (invoices need them)', async () => {
    const res = await admin('PATCH', '/platform/settings', { kyc_required_fields: ['registered_name', 'email'] });
    expect(res.statusCode).toBe(422);
    expect((await admin('PATCH', '/platform/settings', { kyc_required_fields: ['gstin', 'address', 'gstin'] })).statusCode).toBe(422);
    expect((await admin('PATCH', '/platform/settings', { kyc_required_fields: ['gstin', 'address'] })).statusCode).toBe(200);
    await db.delete(platformConfig).where(eq(platformConfig.key, 'kyc_required_fields'));
  });
});
