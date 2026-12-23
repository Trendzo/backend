/**
 * POS day session (POS-P1, P12, P13): every money event takes the store's session for the IST business date and
 * refuses a closed one; close is one atomic step that counts every sale taken before it; the count is blind; a day
 * nobody closed is closed by the sweep as unreconciled.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { auditLog, posDaySessions, posSales } from '@/db/schema/index.js';
import { sweepUnreconciledDays } from '@/shared/pos/day-session.js';
import { freezeClock, raceAll, unfreezeClock } from './helpers/money-kit.js';
import {
  dayClose,
  getSale,
  makePosWorld,
  posCall,
  posData,
  posError,
  returnRaw,
  sell,
  sellRaw,
  type PosWorld,
} from './helpers/pos-kit.js';

let app: ReturnType<typeof buildApp>;
let world: PosWorld;

const sessionOf = async (storeId: string, date: string) =>
  (await db.query.posDaySessions.findFirst({
    where: and(eq(posDaySessions.storeId, storeId), eq(posDaySessions.businessDate, date)),
  }))!;

beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterEach(() => unfreezeClock());
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('day session: opening', () => {
  it('the first sale of an IST date opens that date and the sale carries the session', async () => {
    world = await makePosWorld(app);
    // 19:00 UTC on the 22nd is 00:30 IST on the 23rd.
    freezeClock('2026-12-22T19:00:00Z');
    const { saleId } = await sell(world);
    const session = await sessionOf(world.storeId, '2026-12-23');
    expect(session.status).toBe('open');
    expect(session.openingFloatPaise).toBe(0);
    const row = await db.query.posSales.findFirst({ where: eq(posSales.id, saleId) });
    expect(row?.daySessionId).toBe(session.id);
    expect(await db.query.posDaySessions.findFirst({
      where: and(eq(posDaySessions.storeId, world.storeId), eq(posDaySessions.businessDate, '2026-12-22')),
    })).toBeUndefined();
  });

  it('a manual open with a float works before the first sale, and not after one auto-opened the day', async () => {
    world = await makePosWorld(app);
    freezeClock('2026-12-22T06:00:00Z');
    const open = await posCall(world, world.manager.token, 'POST', '/day/open', { openingFloatPaise: 100_000 });
    expect(open.statusCode, open.body).toBe(200);
    expect(posData(open).openingFloatPaise).toBe(100_000);
    expect((await posCall(world, world.manager.token, 'POST', '/day/open', { openingFloatPaise: 5 })).statusCode).toBe(409);
  });

  it('a manual open is only for today, and a date must be a real calendar date', async () => {
    world = await makePosWorld(app);
    freezeClock('2026-12-22T06:00:00Z');
    const past = await posCall(world, world.manager.token, 'POST', '/day/open', { openingFloatPaise: 0, date: '2026-12-01' });
    expect(past.statusCode).toBe(409);
    const bogus = await posCall(world, world.manager.token, 'POST', '/day/open', { openingFloatPaise: 0, date: '2026-02-31' });
    expect(bogus.statusCode).toBe(422);
    expect((await posCall(world, world.owner.token, 'GET', '/summary?date=2026-13-01')).statusCode).toBe(422);
  });
});

describe('day session: closing', () => {
  it('rejects a sale, return and void on a closed day, until a manager reopens it with a reason (audited)', async () => {
    world = await makePosWorld(app);
    freezeClock('2026-12-22T06:00:00Z');
    const first = await sell(world);
    expect((await dayClose(world, 50_000)).statusCode).toBe(200);

    const blocked = await sellRaw(world);
    expect(blocked.statusCode).toBe(409);
    expect(posError(blocked).code).toBe('pos_day_closed');
    expect((await returnRaw(world, first.saleId)).statusCode).toBe(409);
    const voided = await posCall(world, world.owner.token, 'POST', `/sales/${first.saleId}/void`, { reason: 'oops' });
    expect(voided.statusCode).toBe(409);
    expect(posError(voided).code).toBe('pos_day_closed');

    // Staff cannot reopen; a manager must give a reason.
    expect((await posCall(world, world.staff.token, 'POST', '/day/reopen', { reason: 'late sale' })).statusCode).toBe(403);
    expect((await posCall(world, world.manager.token, 'POST', '/day/reopen', {})).statusCode).toBe(422);
    const reopen = await posCall(world, world.manager.token, 'POST', '/day/reopen', { reason: 'late sale' });
    expect(reopen.statusCode, reopen.body).toBe(200);
    expect(posData(reopen).status).toBe('open');
    expect((await sellRaw(world)).statusCode).toBe(200);

    const audits = await db.select().from(auditLog).where(and(eq(auditLog.action, 'pos.day.reopen'), eq(auditLog.actorId, world.manager.id)));
    expect(audits).toHaveLength(1);
    expect(audits[0]?.note).toBe('late sale');
  });

  it('close is blind: the expected cash is withheld until the count is in, then reported with the variance', async () => {
    world = await makePosWorld(app);
    freezeClock('2026-12-22T06:00:00Z');
    await posCall(world, world.manager.token, 'POST', '/day/open', { openingFloatPaise: 100_000 });
    const { payablePaise } = await sell(world);

    const live = posData(await posCall(world, world.manager.token, 'GET', '/day/current'));
    expect(live.session.status).toBe('open');
    expect(live.expectedCashPaise).toBeNull();
    expect(live.cashCollectedPaise).toBeNull();
    const summary = posData(await posCall(world, world.manager.token, 'GET', '/summary'));
    expect(summary.expectedCashPaise).toBeNull();

    const closed = posData(await dayClose(world, 100_000 + payablePaise - 1_000));
    expect(closed.expectedCashPaise).toBe(100_000 + payablePaise);
    expect(closed.cashVariancePaise).toBe(-1_000);
    const after = posData(await posCall(world, world.manager.token, 'GET', '/day/current'));
    expect(after.expectedCashPaise).toBe(100_000 + payablePaise);
  });

  it('two closes at once: one wins, the other is refused, and the count stored is the winner\'s', async () => {
    world = await makePosWorld(app);
    freezeClock('2026-12-22T06:00:00Z');
    await sell(world);
    const { results } = await raceAll(4, (i) => dayClose(world, 10_000 + i, { token: world.manager.token }));
    const codes = results.map((r) => (r.status === 'fulfilled' ? r.value.statusCode : 0)).sort();
    expect(codes).toEqual([200, 409, 409, 409]);
    const session = await sessionOf(world.storeId, '2026-12-22');
    expect(session.status).toBe('closed');
    expect(session.countedCashPaise).toBeGreaterThanOrEqual(10_000);
  });

  it('a sale racing the close is either in the count or refused: never taken and uncounted', async () => {
    world = await makePosWorld(app);
    freezeClock('2026-12-22T06:00:00Z');
    await sell(world); // the day exists
    const attempts = await raceAll(8, async (i) =>
      i === 4 ? dayClose(world, 0, { token: world.manager.token }) : sellRaw(world),
    );
    const session = await sessionOf(world.storeId, '2026-12-22');
    expect(session.status).toBe('closed');
    const taken = await db.query.posSales.findMany({ where: eq(posSales.daySessionId, session.id) });
    const cashInSessions = taken.reduce((s, r) => s + r.payablePaise, 0);
    expect(session.expectedCashPaise).toBe(session.openingFloatPaise + cashInSessions);
    // Every sale that answered 200 is stamped to this session; every refused one is a 409.
    const won = attempts.fulfilled.filter((r) => r.statusCode === 200).length - 1; // minus the close
    expect(taken.length).toBe(won + 1);
    expect(attempts.fulfilled.filter((r) => r.statusCode >= 400).every((r) => r.statusCode === 409)).toBe(true);
  });
});

describe('day session: a day nobody closed', () => {
  it('the sweep closes a prior IST date as unreconciled with the cash it expected, and leaves today open', async () => {
    world = await makePosWorld(app);
    freezeClock('2026-12-20T06:00:00Z');
    const { payablePaise } = await sell(world);
    freezeClock('2026-12-22T06:00:00Z');
    await sell(world);

    const swept = await sweepUnreconciledDays(db, new Date());
    expect(swept).toBeGreaterThanOrEqual(1);
    const old = await sessionOf(world.storeId, '2026-12-20');
    expect(old.status).toBe('closed');
    expect(old.unreconciled).toBe(true);
    expect(old.countedCashPaise).toBeNull();
    expect(old.expectedCashPaise).toBe(payablePaise);
    expect(old.closedByAccountId).toBeNull();
    expect((await sessionOf(world.storeId, '2026-12-22')).status).toBe('open');
    // Idempotent.
    expect(await sweepUnreconciledDays(db, new Date())).toBe(0);
  });
});

describe('day session: void window', () => {
  it('a void is for the session the sale was rung in; later it must be a return', async () => {
    world = await makePosWorld(app);
    freezeClock('2026-12-20T06:00:00Z');
    const old = await sell(world);
    freezeClock('2026-12-22T06:00:00Z');
    const voided = await posCall(world, world.owner.token, 'POST', `/sales/${old.saleId}/void`, { reason: 'late' });
    expect(voided.statusCode).toBe(409);
    expect(posError(voided).code).toBe('pos_void_window');
    expect((await returnRaw(world, old.saleId)).statusCode).toBe(200);

    const today = await sell(world);
    const ok = await posCall(world, world.owner.token, 'POST', `/sales/${today.saleId}/void`, { reason: 'wrong bill' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await getSale(world, today.saleId)).status).toBe('voided');
  });
});
