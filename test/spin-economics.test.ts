/**
 * Phase 7.6: what a spin wheel can cost. A guest's unclaimed win gives its reserved prize back when it lapses; the
 * account (not the client's device id) holds the daily and claim limits, also under a race; a points budget stops
 * the wheel paying more than it was given.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { consumers, loyaltyTransactions, spinPlays, spinWheelSegments, spinWheels } from '@/db/schema/index.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { sweepExpiredSpinPlays } from '@/shared/spin/issue-prize.js';
import { auth, createMoneyWorld, raceAll } from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

let seq = 0;
const device = () => `eco-dev-${Date.now()}-${++seq}`;
async function newConsumer() {
  const id = newId(IdPrefix.Consumer);
  await db.insert(consumers).values({ id, phone: `+9199${Date.now().toString().slice(-6)}${++seq}`.slice(0, 13), name: 'Spinner' });
  return { id, token: signAccessToken({ sub: id, kind: 'consumer' }) };
}

/** One live wheel with one slice that always wins (points), so every spin is a win. */
async function liveWheel(opts: {
  stockTotal?: number | null;
  points?: number;
  pointsBudget?: number | null;
  spinsPerDevicePerDay?: number;
  maxClaimsPerConsumer?: number | null;
  claimWindowHours?: number;
}) {
  await db.update(spinWheels).set({ status: 'paused' }).where(eq(spinWheels.status, 'active'));
  const wheelId = newId(IdPrefix.SpinWheel);
  await db.insert(spinWheels).values({
    id: wheelId,
    name: `eco-${wheelId}`,
    status: 'active',
    surface: 'both',
    spinsPerDevicePerDay: opts.spinsPerDevicePerDay ?? 5,
    maxClaimsPerConsumer: opts.maxClaimsPerConsumer === undefined ? 1 : opts.maxClaimsPerConsumer,
    guestSpinAllowed: true,
    claimWindowHours: opts.claimWindowHours ?? 168,
    pointsBudget: opts.pointsBudget ?? null,
    validFrom: new Date(Date.now() - 86_400_000),
    validUntil: new Date(Date.now() + 86_400_000),
  });
  const segmentId = newId(IdPrefix.SpinSegment);
  await db.insert(spinWheelSegments).values({
    id: segmentId,
    wheelId,
    sortOrder: 0,
    label: `${opts.points ?? 50}`,
    weightBp: 10_000,
    rewardKind: 'points',
    points: opts.points ?? 50,
    stockTotal: opts.stockTotal ?? null,
  });
  return { wheelId, segmentId };
}
const play = (deviceId: string, token?: string) =>
  app.inject({ method: 'POST', url: '/api/v1/spin/play', ...(token ? { headers: auth(token) } : {}), payload: { deviceId, surface: 'popup' } });
const claim = (token: string, claimToken: string) =>
  app.inject({ method: 'POST', url: '/api/v1/spin/claim', headers: auth(token), payload: { claimToken } });
const segment = async (id: string) => (await db.query.spinWheelSegments.findFirst({ where: eq(spinWheelSegments.id, id) }))!;

describe('a win nobody claimed', () => {
  it('gives its reserved prize back when the claim window is over, once', async () => {
    const { wheelId, segmentId } = await liveWheel({ stockTotal: 1 });
    const guest = await play(device());
    expect(guest.statusCode, guest.body).toBe(200);
    const playId = JSON.parse(guest.body).data.playId as string;
    expect((await segment(segmentId)).stockIssued).toBe(1);
    // The last unit is held by the unclaimed win: nobody else can win it meanwhile.
    expect((await play(device())).statusCode).toBe(409);

    await db.update(spinPlays).set({ claimExpiresAt: new Date(Date.now() - 1000) }).where(eq(spinPlays.id, playId));
    expect(await sweepExpiredSpinPlays(db)).toBeGreaterThanOrEqual(1);
    expect((await segment(segmentId)).stockIssued).toBe(0);
    expect((await db.query.spinPlays.findFirst({ where: eq(spinPlays.id, playId) }))!.status).toBe('expired');
    // The sweep is idempotent.
    expect(await sweepExpiredSpinPlays(db)).toBe(0);
    expect((await segment(segmentId)).stockIssued).toBe(0);
    // And the prize can be won again.
    expect((await play(device())).statusCode).toBe(200);
    void wheelId;
  });

  it('claiming after the window is refused and also releases the prize', async () => {
    const { segmentId } = await liveWheel({ stockTotal: 2 });
    const c = await newConsumer();
    const guest = JSON.parse((await play(device())).body).data as { playId: string; claimToken: string };
    await db.update(spinPlays).set({ claimExpiresAt: new Date(Date.now() - 1000) }).where(eq(spinPlays.id, guest.playId));
    const res = await claim(c.token, guest.claimToken);
    expect(res.statusCode).toBe(409);
    expect((await segment(segmentId)).stockIssued).toBe(0);
  });
});

describe('the account holds the limits, not the device', () => {
  it('one account cannot spin past the daily limit by changing its device id', async () => {
    await liveWheel({ spinsPerDevicePerDay: 1, maxClaimsPerConsumer: null });
    const c = await newConsumer();
    expect((await play(device(), c.token)).statusCode).toBe(200);
    expect((await play(device(), c.token)).statusCode).toBe(409);
  });

  it('two pending wins claimed at once by one account: the claim limit lets exactly one through', async () => {
    const { wheelId } = await liveWheel({ spinsPerDevicePerDay: 5, maxClaimsPerConsumer: 1 });
    const c = await newConsumer();
    const wins = [] as string[];
    for (let i = 0; i < 3; i++) wins.push(JSON.parse((await play(device())).body).data.claimToken);
    const raced = await raceAll(3, (i) => claim(c.token, wins[i]!));
    const ok = raced.fulfilled.filter((r) => r.statusCode === 200);
    expect(ok).toHaveLength(1);
    const claimed = await db.select().from(spinPlays).where(and(eq(spinPlays.wheelId, wheelId), eq(spinPlays.consumerId, c.id), eq(spinPlays.status, 'claimed')));
    expect(claimed).toHaveLength(1);
    const pts = await db.select().from(loyaltyTransactions).where(eq(loyaltyTransactions.consumerId, c.id));
    expect(pts).toHaveLength(1);
  });
});

describe('the slices of a wheel that has been spun', () => {
  it('cannot be replaced, so a pending win keeps its slice, its points and its reserved prize', async () => {
    const { wheelId } = await liveWheel({ points: 50 });
    expect((await play(device())).statusCode).toBe(200);
    const admin = (await createMoneyWorld(app)).adminToken;
    const res = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/spin-wheels/${wheelId}/segments`,
      headers: auth(admin),
      payload: { segments: [{ label: 'A', weightBp: 5000, rewardKind: 'none' }, { label: 'B', weightBp: 5000, rewardKind: 'none' }] },
    });
    expect(res.statusCode).toBe(409);
  });
});

describe('a points budget', () => {
  it('stops the wheel paying out more points than it was given', async () => {
    const { wheelId } = await liveWheel({ points: 50, pointsBudget: 100, spinsPerDevicePerDay: 10, maxClaimsPerConsumer: null });
    const results = [] as number[];
    for (let i = 0; i < 4; i++) results.push((await play(device())).statusCode);
    expect(results.filter((s) => s === 200)).toHaveLength(2);
    expect(results.filter((s) => s === 409)).toHaveLength(2);
    // A lapsed win frees its points for the next spinner.
    const [one] = await db.select().from(spinPlays).where(and(eq(spinPlays.wheelId, wheelId), eq(spinPlays.status, 'pending_claim'))).limit(1);
    await db.update(spinPlays).set({ claimExpiresAt: new Date(Date.now() - 1000) }).where(eq(spinPlays.id, one!.id));
    await sweepExpiredSpinPlays(db);
    expect((await play(device())).statusCode).toBe(200);
  });

  it('holds under a race: ten spins at once never promise more than the budget', async () => {
    const { wheelId } = await liveWheel({ points: 50, pointsBudget: 150, spinsPerDevicePerDay: 10, maxClaimsPerConsumer: null });
    const raced = await raceAll(10, () => play(device()));
    const won = raced.fulfilled.filter((r) => r.statusCode === 200).length;
    expect(won).toBe(3);
    const rows = await db.select().from(spinPlays).where(eq(spinPlays.wheelId, wheelId));
    expect(rows.filter((r) => r.status === 'pending_claim')).toHaveLength(3);
  });
});
