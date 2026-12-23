/**
 * Phase 7.5: a referral is linked when the code is redeemed and paid when the referee's first order closes.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { addresses, consumerFlags, consumers, loyaltyTransactions, platformConfig, referrals } from '@/db/schema/index.js';
import { newId } from '@/shared/ids.js';
import { rewardReferralOnClose } from '@/shared/referrals/reward-referral.js';
import { auth, createMoneyWorld, drainJobs, makeClosedOrder, placeOrder, type MoneyWorld } from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

let codeSeq = 0;
async function referrerCode(w: MoneyWorld) {
  const code = `TREF${Date.now().toString(36)}${++codeSeq}`.toUpperCase();
  await db.update(consumers).set({ referralCode: code }).where(eq(consumers.id, w.consumerId));
  return code;
}
const redeem = (w: MoneyWorld, code: string) =>
  app.inject({ method: 'POST', url: '/api/v1/consumer/referrals/redeem', headers: auth(w.consumerToken), payload: { code } });
const pointsOf = async (consumerId: string, kind = 'bonus') =>
  (await db.select().from(loyaltyTransactions).where(and(eq(loyaltyTransactions.consumerId, consumerId), eq(loyaltyTransactions.kind, kind as 'bonus'))))
    .reduce((s, r) => s + r.points, 0);
const referralOf = async (refereeId: string) => (await db.query.referrals.findFirst({ where: eq(referrals.refereeConsumerId, refereeId) }))!;

/** Move a world's address elsewhere, so two worlds are two households. */
async function moveHouse(w: MoneyWorld, line1: string) {
  await db.update(addresses).set({ line1 }).where(eq(addresses.id, w.addressId));
}

describe('redeeming a referral code', () => {
  it('only links the pair: nothing is granted yet', async () => {
    const referrer = await createMoneyWorld(app);
    const referee = await createMoneyWorld(app);
    const res = await redeem(referee, await referrerCode(referrer));
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body).data.refereePointsOnFirstOrder).toBeGreaterThan(0);
    expect(await referralOf(referee.consumerId)).toMatchObject({ status: 'pending', referrerPoints: 0, refereePoints: 0 });
    expect(await pointsOf(referrer.consumerId)).toBe(0);
    expect(await pointsOf(referee.consumerId)).toBe(0);
  });

  it('refuses your own code, an unknown code, a second code, a loop and a code after ordering', async () => {
    const a = await createMoneyWorld(app);
    const b = await createMoneyWorld(app);
    const c = await createMoneyWorld(app);
    const codeA = await referrerCode(a);
    const codeB = await referrerCode(b);
    expect((await redeem(a, codeA)).statusCode).toBe(400);
    expect((await redeem(b, 'NOSUCHCODE')).statusCode).toBe(404);
    expect((await redeem(b, codeA)).statusCode).toBe(200);
    expect((await redeem(b, await referrerCode(c))).statusCode).toBe(409); // already used a code
    // a referred... no: b used a's code, so a using b's code would be a loop.
    expect((await redeem(a, codeB)).statusCode).toBe(400);
    // A customer who has already ordered is not new.
    await placeOrder(c);
    expect((await redeem(c, codeA)).statusCode).toBe(409);
  });
});

describe('the reward', () => {
  it('is paid to both sides when the referee\'s first order closes, once', async () => {
    const referrer = await createMoneyWorld(app);
    const referee = await createMoneyWorld(app);
    await moveHouse(referee, '99 Other Street');
    await redeem(referee, await referrerCode(referrer));
    const order = await makeClosedOrder(referee);
    await drainJobs();
    const row = await referralOf(referee.consumerId);
    expect(row).toMatchObject({ status: 'rewarded', rewardOrderId: order.id });
    expect(row.referrerPoints).toBeGreaterThan(0);
    expect(row.refereePoints).toBeGreaterThan(0);
    expect(await pointsOf(referrer.consumerId)).toBe(row.referrerPoints);
    expect(await pointsOf(referee.consumerId)).toBe(row.refereePoints);
    // A re-delivered job grants nothing more.
    await rewardReferralOnClose(order.id);
    expect(await pointsOf(referrer.consumerId)).toBe(row.referrerPoints);
    expect(await pointsOf(referee.consumerId)).toBe(row.refereePoints);
  });

  it('is not paid before the order closes', async () => {
    const referrer = await createMoneyWorld(app);
    const referee = await createMoneyWorld(app);
    await moveHouse(referee, '12 Elsewhere Road');
    await redeem(referee, await referrerCode(referrer));
    const { orderId } = await placeOrder(referee);
    await drainJobs();
    expect(await rewardReferralOnClose(orderId)).toEqual({ rewarded: false });
    expect((await referralOf(referee.consumerId)).status).toBe('pending');
  });

  it('is refused when the referee orders to the referrer\'s own address', async () => {
    const referrer = await createMoneyWorld(app);
    const referee = await createMoneyWorld(app);
    await redeem(referee, await referrerCode(referrer));
    await placeOrder(referrer); // both worlds share the default address
    await makeClosedOrder(referee);
    await drainJobs();
    expect(await referralOf(referee.consumerId)).toMatchObject({ status: 'rejected', rejectedReason: 'same_address' });
    expect(await pointsOf(referrer.consumerId)).toBe(0);
    expect(await pointsOf(referee.consumerId)).toBe(0);
  });

  it('skips a rewards-banned side and a referrer who is at the cap, but still pays the other side', async () => {
    const referrer = await createMoneyWorld(app);
    const referee = await createMoneyWorld(app);
    await moveHouse(referee, '7 Cap Lane');
    await redeem(referee, await referrerCode(referrer));
    await db.insert(platformConfig).values({ key: 'referral_max_rewards_per_referrer', value: 0 }).onConflictDoUpdate({ target: platformConfig.key, set: { value: 0 } });
    try {
      await makeClosedOrder(referee);
      await drainJobs();
      const row = await referralOf(referee.consumerId);
      expect(row.status).toBe('rewarded');
      expect(row.referrerPoints).toBe(0);
      expect(row.refereePoints).toBeGreaterThan(0);
      expect(await pointsOf(referrer.consumerId)).toBe(0);
    } finally {
      await db.delete(platformConfig).where(eq(platformConfig.key, 'referral_max_rewards_per_referrer'));
    }

    const banned = await createMoneyWorld(app);
    const friend = await createMoneyWorld(app);
    await moveHouse(friend, '8 Ban Lane');
    await redeem(friend, await referrerCode(banned));
    await db.insert(consumerFlags).values({ id: newId('cfl'), consumerId: banned.consumerId, kind: 'rewards_ban', reason: 'test ban' } as never);
    await makeClosedOrder(friend);
    await drainJobs();
    const r2 = await referralOf(friend.consumerId);
    expect(r2.referrerPoints).toBe(0);
    expect(r2.refereePoints).toBeGreaterThan(0);
  });
});
