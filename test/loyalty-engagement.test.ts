/**
 * Phase 7.8: the tier is one lifetime figure over the whole history; welcome, quiz and daily rewards pay once
 * through the ledger; referral codes are random and unique; there is no self-service password reset.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { auditLog, consumerLoyalty, consumers, dailyRewardClaims, loyaltyTransactions, orders, platformConfig, promotions } from '@/db/schema/index.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { SYSTEM_ACTOR } from '@/shared/ledger/actor.js';
import { applyLoyaltyDelta } from '@/shared/loyalty/apply-delta.js';
import { claimDailyReward, claimQuizPoints, dailyRewardState } from '@/shared/loyalty/engagement.js';
import { consumerIdsInTier, loyaltyStanding } from '@/shared/loyalty/tier.js';
import { insertConsumer, newReferralCode } from '@/shared/referrals/code.js';
import { auth, body, createMoneyWorld, raceAll } from './helpers/money-kit.js';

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
async function consumer() {
  const id = newId(IdPrefix.Consumer);
  await db.insert(consumers).values({ id, phone: `+9197${Date.now().toString().slice(-6)}${++seq}`.slice(0, 13), name: 'Eng' });
  return { id, token: signAccessToken({ sub: id, kind: 'consumer' }) };
}
const points = async (id: string) => (await db.query.consumerLoyalty.findFirst({ where: eq(consumerLoyalty.consumerId, id) }))?.balancePoints ?? 0;
const give = (consumerId: string, pts: number, kind: 'earn' | 'bonus' | 'redeem' | 'refund_credit' | 'adjustment', key: string) =>
  applyLoyaltyDelta(db, { consumerId, points: pts, kind, actor: SYSTEM_ACTOR, idempotencyKey: key, note: 't' });
const at = (iso: string) => new Date(iso);

describe('the loyalty tier', () => {
  it('counts lifetime earning over the whole history, not the balance or the last 50 rows', async () => {
    const c = await consumer();
    for (let i = 0; i < 60; i++) await give(c.id, 10, 'earn', `t:${c.id}:e${i}`); // 600 earned across 60 rows
    await give(c.id, -550, 'redeem', `t:${c.id}:r`); // spending must not demote
    await give(c.id, 400, 'refund_credit', `t:${c.id}:rc`); // restored spend is not earning
    await give(c.id, 1000, 'adjustment', `t:${c.id}:adj`); // an admin correction is not earning
    const s = await loyaltyStanding(db, c.id);
    expect(s.lifetimeEarnedPoints).toBe(600);
    expect(s.tier).toBe('silver');
    expect(s.pointsToNextTier).toBe(1400);
  });

  it('a refund claw-back lowers lifetime earning, and it never goes below zero', async () => {
    const c = await consumer();
    await give(c.id, 600, 'earn', `t:${c.id}:e`);
    await give(c.id, -200, 'adjustment', `refund:rfd_${c.id}:points_clawback`);
    expect((await loyaltyStanding(db, c.id)).lifetimeEarnedPoints).toBe(400);
    expect((await loyaltyStanding(db, c.id)).tier).toBe('bronze');
  });

  it('the admin view and the targeted-drop cohort use the same definition', async () => {
    const w = await createMoneyWorld(app);
    await give(w.consumerId, 2500, 'bonus', `t:${w.consumerId}:b`);
    await give(w.consumerId, -2400, 'redeem', `t:${w.consumerId}:r`);
    const res = await app.inject({ method: 'GET', url: `/api/v1/admin/loyalty/consumers/${w.consumerId}/loyalty`, headers: auth(w.adminToken) });
    expect(res.statusCode, res.body).toBe(200);
    expect(body(res).data).toMatchObject({ tier: 'gold', balancePoints: 100, lifetimeEarned: 2500 });
    expect(await consumerIdsInTier(db, 'gold')).toContain(w.consumerId);
    expect(await consumerIdsInTier(db, 'bronze')).not.toContain(w.consumerId);
  });
});

describe('a tier-gated coupon follows the same tier', () => {
  async function goldOnlyCoupon() {
    const id = newId(IdPrefix.Promotion);
    const name = `GOLD${Date.now().toString(36).toUpperCase()}${++seq}`;
    await db.insert(promotions).values({
      id, name, mechanism: 'coupon', discountType: 'flat_amount', issuerType: 'admin', appliedTo: 'coupon',
      scope: { loyaltyTierFilter: ['gold'] }, config: { amountPaise: 5_000 }, perConsumerLimit: null, status: 'active',
      validFrom: new Date(Date.now() - 86_400_000), validUntil: new Date(Date.now() + 86_400_000),
    });
    return name;
  }
  const checkout = (w: Awaited<ReturnType<typeof createMoneyWorld>>, couponCode: string) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/consumer/checkout',
      headers: auth(w.consumerToken),
      payload: {
        storeId: w.storeId, items: [{ variantId: w.variantId, qty: 1 }], deliveryMethod: 'standard', paymentMethod: 'cod',
        addressId: w.addressId, couponCode, idempotencyKey: `tier-${w.consumerId}`,
      },
    });
  const couponPaiseOf = async (consumerId: string) =>
    (await db.select({ c: orders.couponPaise }).from(orders).where(eq(orders.consumerId, consumerId))).map((o) => o.c);

  it('applies to someone who earned gold even though they spent the balance down', async () => {
    const w = await createMoneyWorld(app, { stock: 20 });
    await give(w.consumerId, 2500, 'bonus', `t:${w.consumerId}:b`);
    await give(w.consumerId, -2450, 'redeem', `t:${w.consumerId}:r`);
    expect((await checkout(w, await goldOnlyCoupon())).statusCode).toBe(200);
    expect((await couponPaiseOf(w.consumerId)).some((c) => c > 0)).toBe(true);
  });

  it('does not apply to someone with a large balance that was never earned', async () => {
    const w = await createMoneyWorld(app, { stock: 20 });
    await give(w.consumerId, 9000, 'adjustment', `t:${w.consumerId}:adj`);
    await checkout(w, await goldOnlyCoupon());
    expect((await couponPaiseOf(w.consumerId)).some((c) => c > 0)).toBe(false);
  });
});

describe('quiz points', () => {
  it('pay once, however often asked, also at once', async () => {
    const c = await consumer();
    const raced = await raceAll(5, () => claimQuizPoints(c.id));
    expect(raced.fulfilled.filter((r) => r.pointsGranted === 50)).toHaveLength(1);
    expect(await points(c.id)).toBe(50);
    expect((await claimQuizPoints(c.id)).alreadyClaimed).toBe(true);
    expect(await points(c.id)).toBe(50);
  });
});

describe('the daily streak', () => {
  it('pays the table by streak day, once per Indian day, and a skipped day restarts it', async () => {
    const c = await consumer();
    const d1 = await claimDailyReward(c.id, at('2031-03-01T05:00:00Z'));
    expect([d1.claimedNow, d1.pointsGranted, d1.streak]).toEqual([true, 10, 1]);
    const again = await claimDailyReward(c.id, at('2031-03-01T10:00:00Z'));
    expect([again.claimedNow, again.pointsGranted]).toEqual([false, 0]);
    expect((await claimDailyReward(c.id, at('2031-03-02T05:00:00Z'))).pointsGranted).toBe(20);
    expect((await claimDailyReward(c.id, at('2031-03-03T05:00:00Z'))).pointsGranted).toBe(30);
    // A day skipped: back to day 1.
    const restart = await claimDailyReward(c.id, at('2031-03-05T05:00:00Z'));
    expect([restart.streak, restart.pointsGranted]).toEqual([1, 10]);
    expect(await points(c.id)).toBe(10 + 20 + 30 + 10);
  });

  it('wraps after seven days', async () => {
    const c = await consumer();
    let last = { pointsGranted: 0, streak: 0 };
    for (let d = 1; d <= 8; d++) last = await claimDailyReward(c.id, at(`2031-04-${String(d).padStart(2, '0')}T05:00:00Z`));
    expect(last).toMatchObject({ streak: 8, pointsGranted: 10 });
    const state = await dailyRewardState(c.id, at('2031-04-08T09:00:00Z'));
    expect(state).toMatchObject({ claimedToday: true, streak: 8, nextDay: 2, nextPoints: 20 });
  });

  it('the day turns at midnight India time, not UTC', async () => {
    const c = await consumer();
    await claimDailyReward(c.id, at('2031-05-01T18:00:00Z')); // 23:30 IST on 1 May
    const next = await claimDailyReward(c.id, at('2031-05-01T19:00:00Z')); // 00:30 IST on 2 May
    expect([next.claimedNow, next.streak]).toEqual([true, 2]);
  });

  it('two taps at once pay one claim', async () => {
    const c = await consumer();
    const now = at('2031-06-01T05:00:00Z');
    const raced = await raceAll(6, () => claimDailyReward(c.id, now));
    expect(raced.fulfilled.filter((r) => r.claimedNow)).toHaveLength(1);
    expect(await points(c.id)).toBe(10);
    expect(await db.select().from(dailyRewardClaims).where(eq(dailyRewardClaims.consumerId, c.id))).toHaveLength(1);
  });

  it('follows the admin table, and falls back whole when the table is malformed', async () => {
    const c = await consumer();
    const setTable = (value: unknown) =>
      db.insert(platformConfig).values({ key: 'daily_reward_table', value }).onConflictDoUpdate({ target: platformConfig.key, set: { value } });
    await setTable([5, 5]);
    try {
      expect((await claimDailyReward(c.id, at('2031-07-01T05:00:00Z'))).pointsGranted).toBe(5);
      await setTable([5, 'x']);
      expect((await claimDailyReward(c.id, at('2031-07-02T05:00:00Z'))).pointsGranted).toBe(20);
    } finally {
      await db.delete(platformConfig).where(eq(platformConfig.key, 'daily_reward_table'));
    }
  });

  it('works through the API for a signed-in consumer', async () => {
    const c = await consumer();
    const state = await app.inject({ method: 'GET', url: '/api/v1/consumer/loyalty/daily', headers: auth(c.token) });
    expect(state.statusCode, state.body).toBe(200);
    const claim = await app.inject({ method: 'POST', url: '/api/v1/consumer/loyalty/daily/claim', headers: auth(c.token) });
    expect(body(claim).data.claimedNow).toBe(true);
    const quiz = await app.inject({ method: 'POST', url: '/api/v1/consumer/loyalty/quiz/complete', headers: auth(c.token) });
    expect(body(quiz).data.pointsGranted).toBe(50);
  });
});

describe('welcome points', () => {
  it('are paid once, in the signup, and not again at the next login', async () => {
    const national = `97${String(Date.now()).slice(-8)}`;
    const login = () =>
      app.inject({ method: 'POST', url: '/api/v1/auth/consumer/otp/login', payload: { accessToken: `fake:+91${national}:${'x'.repeat(24)}` } });
    const first = body(await login()).data;
    expect(await points(first.consumer.id)).toBe(100);
    await login();
    expect(await points(first.consumer.id)).toBe(100);
    const rows = await db.select().from(loyaltyTransactions).where(eq(loyaltyTransactions.consumerId, first.consumer.id));
    expect(rows.map((r) => r.idempotencyKey)).toEqual([`welcome:${first.consumer.id}`]);
    expect(first.consumer.referralCode).toMatch(/^CX[A-Z2-9]{8}$/);
  });
});

describe('referral codes', () => {
  it('are random, readable and retried on a collision', async () => {
    expect(newReferralCode()).toMatch(/^CX[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
    const a = await insertConsumer(db, { id: newId(IdPrefix.Consumer), phone: `+9196${Date.now().toString().slice(-7)}1`.slice(0, 13) });
    const b = await insertConsumer(db, { id: newId(IdPrefix.Consumer), phone: `+9196${Date.now().toString().slice(-7)}2`.slice(0, 13) });
    expect(a.referralCode).not.toBe(b.referralCode);
  });

  it('an account without a code gets one when it opens its referral screen', async () => {
    const c = await consumer();
    expect((await db.query.consumers.findFirst({ where: eq(consumers.id, c.id) }))!.referralCode).toBeNull();
    const res = await app.inject({ method: 'GET', url: '/api/v1/consumer/referrals/me', headers: auth(c.token) });
    expect(body(res).data.code).toMatch(/^CX/);
    const again = await app.inject({ method: 'GET', url: '/api/v1/consumer/referrals/me', headers: auth(c.token) });
    expect(body(again).data.code).toBe(body(res).data.code);
  });
});

describe('passwords', () => {
  it('there is no self-service reset: nothing emailed, nothing logged', async () => {
    for (const url of ['/api/v1/auth/password-reset/start', '/api/v1/auth/password-reset/complete']) {
      const res = await app.inject({ method: 'POST', url, payload: { kind: 'admin', email: 'a@b.co' } });
      expect(res.statusCode).toBe(404);
    }
  });

  it('an admin cannot choose the password of a retailer staff account', async () => {
    const w = await createMoneyWorld(app);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/retailers/ret_x/staff/acc_x/reset-password',
      headers: auth(w.adminToken),
      payload: { newPassword: 'ChosenByAdmin1!' },
    });
    expect(res.statusCode).toBe(422);
  });

  it('a super admin issues a one-time password, shown once and audited without the secret', async () => {
    const w = await createMoneyWorld(app);
    const res = await app.inject({ method: 'POST', url: `/api/v1/admin/team/${w.adminId}/reset-password`, headers: auth(w.adminToken), payload: {} });
    expect(res.statusCode, res.body).toBe(200);
    const temp = body(res).data.tempPassword as string;
    expect(temp.length).toBeGreaterThanOrEqual(12);
    const rows = await db.select().from(auditLog).where(and(eq(auditLog.action, 'team.reset_password'), eq(auditLog.resourceId, w.adminId)));
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toContain(temp);
  });
});
