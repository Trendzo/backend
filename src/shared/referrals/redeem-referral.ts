/**
 * Referral redemption. The current consumer (referee) enters a friend's (referrer's) code. That only
 * LINKS the pair: nothing is granted until the referee's first order is closed (`reward-referral.ts`),
 * so a code is worth something only to a real customer who bought and kept something.
 *
 * Refused: an unknown code, your own code, a second code, a code from someone you already referred
 * (A refers B, B refers A), and a code entered after your first order (referrals are for new customers).
 */
import { and, eq, inArray, ne } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { consumers, orders, platformConfig, referrals } from '@/db/schema/index.js';
import { isUniqueViolation } from '@/shared/db/errors.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';

export type RedeemReferralResult = {
  referrerName: string;
  /** Points the referee gets once their first order closes (0 = none). */
  refereePointsOnFirstOrder: number;
};

export async function redeemReferral(
  database: typeof Db,
  input: { refereeConsumerId: string; code: string },
): Promise<RedeemReferralResult> {
  const referrer = await database.query.consumers.findFirst({
    where: eq(consumers.referralCode, input.code.trim().toUpperCase()),
    columns: { id: true, name: true, status: true },
  });
  if (!referrer || referrer.status !== 'active') {
    throw new AppError(404, ErrorCode.ReferralCodeInvalid, 'Referral code not found');
  }
  if (referrer.id === input.refereeConsumerId) {
    throw new AppError(400, ErrorCode.ReferralSelf, 'You cannot redeem your own referral code');
  }

  // A referral is for someone who has not bought yet: an order already placed (and not cancelled) is a customer.
  const [ordered] = await database
    .select({ id: orders.id })
    .from(orders)
    .where(and(eq(orders.consumerId, input.refereeConsumerId), ne(orders.status, 'cancelled')))
    .limit(1);
  if (ordered) {
    throw new AppError(409, ErrorCode.ReferralAlreadyUsed, 'Referral codes are for customers who have not ordered yet');
  }
  // Loops: if I referred them, their code cannot refer me back.
  const [loop] = await database
    .select({ id: referrals.id })
    .from(referrals)
    .where(and(eq(referrals.referrerConsumerId, input.refereeConsumerId), eq(referrals.refereeConsumerId, referrer.id)))
    .limit(1);
  if (loop) {
    throw new AppError(400, ErrorCode.ReferralSelf, 'You already referred this person, so you cannot use their code');
  }

  const [cfg] = await database
    .select({ value: platformConfig.value })
    .from(platformConfig)
    .where(inArray(platformConfig.key, ['referred_points']))
    .limit(1);
  const refereePointsOnFirstOrder = typeof cfg?.value === 'number' ? cfg.value : 100;

  try {
    await database.insert(referrals).values({
      id: newId(IdPrefix.Referral),
      referrerConsumerId: referrer.id,
      refereeConsumerId: input.refereeConsumerId,
      referrerPoints: 0,
      refereePoints: 0,
      status: 'pending',
    });
  } catch (err) {
    // The referee unique index rejects a second redemption.
    if (isUniqueViolation(err)) {
      throw new AppError(409, ErrorCode.ReferralAlreadyUsed, 'You have already used a referral code');
    }
    throw err;
  }

  // OTP-only consumers may not have set a name yet.
  return { referrerName: referrer.name ?? 'Your friend', refereePointsOnFirstOrder };
}
