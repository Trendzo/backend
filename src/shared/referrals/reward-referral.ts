/**
 * Pay a referral when the referee's first order closes. Runs from the outbox on every order that closes
 * (the delivery funnel enqueues it), and is idempotent: the referral row is claimed `pending → rewarded`
 * under its row lock and both ledger keys are the referral's, so a re-delivered job grants nothing twice.
 *
 * Not paid (the referral is `rejected` with the reason, or the side gets 0):
 *  - the referee ordered to the referrer's own address (two accounts, one household),
 *  - a side with an open rewards ban,
 *  - the referrer's side once they have earned the per-referrer cap (`referral_max_rewards_per_referrer`).
 */
import { and, count, eq, ne, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { orders, referrals } from '@/db/schema/index.js';
import { readConfigNumber } from '@/shared/config/read.js';
import type { Tx } from '@/shared/db/executor.js';
import { SYSTEM_ACTOR } from '@/shared/ledger/actor.js';
import { applyLoyaltyDelta } from '@/shared/loyalty/apply-delta.js';
import { isRewardsBanned } from '@/shared/loyalty/grant.js';

export const DEFAULT_REFERRER_POINTS = 200;
export const DEFAULT_REFEREE_POINTS = 100;
export const DEFAULT_MAX_REWARDS_PER_REFERRER = 25;

async function sharesAddress(tx: Tx, order: typeof orders.$inferSelect, referrerId: string): Promise<boolean> {
  if (!order.addressLine1Snap || !order.addressPincodeSnap) return false;
  const [hit] = await tx
    .select({ id: orders.id })
    .from(orders)
    .where(
      and(
        eq(orders.consumerId, referrerId),
        ne(orders.status, 'cancelled'),
        eq(orders.addressPincodeSnap, order.addressPincodeSnap),
        sql`lower(trim(${orders.addressLine1Snap})) = lower(trim(${order.addressLine1Snap}))`,
      ),
    )
    .limit(1);
  return Boolean(hit);
}

export async function rewardReferralOnClose(orderId: string): Promise<{ rewarded: boolean }> {
  return db.transaction(async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId));
    if (!order || order.status !== 'closed') return { rewarded: false };

    const [referral] = await tx
      .select()
      .from(referrals)
      .where(and(eq(referrals.refereeConsumerId, order.consumerId), eq(referrals.status, 'pending')))
      .for('update');
    if (!referral) return { rewarded: false };

    if (await sharesAddress(tx, order, referral.referrerConsumerId)) {
      await tx
        .update(referrals)
        .set({ status: 'rejected', rejectedReason: 'same_address' })
        .where(eq(referrals.id, referral.id));
      return { rewarded: false };
    }

    const referrerPoints = await readConfigNumber(tx, 'referrer_points', DEFAULT_REFERRER_POINTS);
    const refereePoints = await readConfigNumber(tx, 'referred_points', DEFAULT_REFEREE_POINTS);
    const cap = await readConfigNumber(tx, 'referral_max_rewards_per_referrer', DEFAULT_MAX_REWARDS_PER_REFERRER);
    const [{ n: rewardedSoFar } = { n: 0 }] = await tx
      .select({ n: count() })
      .from(referrals)
      .where(and(eq(referrals.referrerConsumerId, referral.referrerConsumerId), eq(referrals.status, 'rewarded')));

    const grant = async (consumerId: string, points: number, side: 'referrer' | 'referee', allowed: boolean) => {
      if (points <= 0 || !allowed || (await isRewardsBanned(consumerId, tx))) return 0;
      await applyLoyaltyDelta(tx, {
        consumerId,
        points,
        kind: 'bonus',
        actor: SYSTEM_ACTOR,
        idempotencyKey: `referral:${referral.id}:${side}`,
        refOrderId: order.id,
        note: side === 'referrer' ? `Referral bonus: ${referral.refereeConsumerId} ordered` : 'Referral welcome bonus',
      });
      return points;
    };
    const referrerGranted = await grant(referral.referrerConsumerId, referrerPoints, 'referrer', rewardedSoFar < cap);
    const refereeGranted = await grant(referral.refereeConsumerId, refereePoints, 'referee', true);

    await tx
      .update(referrals)
      .set({
        status: 'rewarded',
        referrerPoints: referrerGranted,
        refereePoints: refereeGranted,
        rewardedAt: new Date(),
        rewardOrderId: order.id,
      })
      .where(eq(referrals.id, referral.id));
    return { rewarded: true };
  });
}
