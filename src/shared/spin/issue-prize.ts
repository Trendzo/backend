/**
 * Turns a won slice into something the consumer actually holds.
 *
 * Two prize shapes, two existing mechanisms — no new rewards system:
 *
 *   promotion → a single-use `voucher_codes` row with `assigned_consumer_id` set. That one
 *               row is already understood end to end: `compute-quote.ts` rejects it for
 *               anyone else (and for guests), `place-order.ts` burns it with a CAS, and
 *               `promotion_redemptions` logs the spend. All the eligibility the admin
 *               attached — min order value, first-order-only, per-consumer limit, tier,
 *               store scope, expiry — is the promotion's, enforced where it always was.
 *
 *   points    → `applyLoyaltyDelta(kind:'bonus')`, the same call the referral bonus uses
 *               for a non-purchase award.
 *
 * Until now the only code that could create an assigned voucher was two admin HTTP
 * handlers, inline. This is that logic factored into something callable.
 */
import { and, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { promotionConsumerGrants, spinPlays, spinWheelSegments, voucherCodes } from '@/db/schema/index.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { SYSTEM_ACTOR } from '@/shared/ledger/actor.js';
import { applyLoyaltyDelta } from '@/shared/loyalty/apply-delta.js';
import { generateCodes } from '@/shared/promotions/voucher-codes.js';

type Tx = Parameters<Parameters<typeof Db.transaction>[0]>[0];

/** Postgres unique-violation. The voucher-code generator's contract says to re-roll on it. */
const UNIQUE_VIOLATION = '23505';

function isUniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: string }).code === UNIQUE_VIOLATION;
}

/**
 * Mint a single-use voucher for `promotionId` bound to `consumerId`.
 *
 * The code alphabet has ~1.1e12 members so collisions are theoretical, but the DB owns
 * uniqueness and the generator's header is explicit that callers must catch 23505 and
 * re-roll. Five attempts is far past the point of suspecting anything but a real bug.
 */
export async function issueAssignedVoucher(
  tx: Tx,
  args: { promotionId: string; consumerId: string; prefix?: string; source: string },
): Promise<{ voucherCodeId: string; code: string }> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateCodes(1, args.prefix ?? '')[0]!;
    const voucherCodeId = newId(IdPrefix.VoucherCode);
    try {
      await tx.insert(voucherCodes).values({
        id: voucherCodeId,
        promotionId: args.promotionId,
        code,
        totalUses: 1,
        assignedConsumerId: args.consumerId,
      });

      /**
       * Mirror the grant so the consumer's rewards list can join uniformly across coupon
       * and voucher grants, exactly as the targeted-drop path does. `source` distinguishes
       * this from an admin push. The unique (promotion, consumer) index means a second win
       * on the same promotion cannot add a second grant row — that is fine and deliberate:
       * the voucher above is the prize, the grant is only the wallet entry.
       */
      await tx
        .insert(promotionConsumerGrants)
        .values({
          id: newId(IdPrefix.PromotionGrant),
          promotionId: args.promotionId,
          consumerId: args.consumerId,
          source: args.source,
          voucherCodeId,
        })
        .onConflictDoNothing({
          target: [promotionConsumerGrants.promotionId, promotionConsumerGrants.consumerId],
        });

      return { voucherCodeId, code };
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      // Collided on voucher_codes.code — re-roll and try again.
    }
  }
  throw new Error('could not mint a unique voucher code after 5 attempts');
}

/** Award points for a non-purchase event, through the one loyalty choke-point. */
export async function issuePoints(
  tx: Tx,
  args: { consumerId: string; points: number; note: string; playId: string },
): Promise<void> {
  await applyLoyaltyDelta(tx, {
    consumerId: args.consumerId,
    points: args.points,
    kind: 'bonus',
    actor: SYSTEM_ACTOR,
    idempotencyKey: `spin:${args.playId}:points`,
    note: args.note,
  });
}

/**
 * Claim one unit of a slice's global stock.
 *
 * Compare-and-swap in the same shape as `bumpPromotionCounter` — `UPDATE … WHERE capacity
 * remains RETURNING`. Returns false when the slice sold out between the draw and here,
 * which the caller treats as "re-draw", not as an error. Without this, two people spinning
 * at the same millisecond could both win the last jackpot.
 */
export async function claimSegmentStock(tx: Tx, segmentId: string): Promise<boolean> {
  const [row] = await tx
    .update(spinWheelSegments)
    .set({ stockIssued: sql`${spinWheelSegments.stockIssued} + 1` })
    .where(
      and(
        eq(spinWheelSegments.id, segmentId),
        or(
          isNull(spinWheelSegments.stockTotal),
          lt(spinWheelSegments.stockIssued, spinWheelSegments.stockTotal),
        ),
      ),
    )
    .returning({ id: spinWheelSegments.id });
  return Boolean(row);
}

/**
 * Give back what a win that was never claimed had reserved, and mark it expired. The `pending_claim → expired`
 * swap decides the one caller that releases, so a claim attempt and the sweep meeting on the same play release
 * its stock once. Only slices with a stock cap reserved anything at play time.
 */
export async function expireSpinPlay(tx: Tx, playId: string): Promise<boolean> {
  const [play] = await tx
    .update(spinPlays)
    .set({ status: 'expired' })
    .where(and(eq(spinPlays.id, playId), eq(spinPlays.status, 'pending_claim')))
    .returning({ segmentId: spinPlays.segmentId });
  if (!play) return false;
  await tx
    .update(spinWheelSegments)
    .set({ stockIssued: sql`greatest(${spinWheelSegments.stockIssued} - 1, 0)` })
    .where(and(eq(spinWheelSegments.id, play.segmentId), isNotNull(spinWheelSegments.stockTotal)));
  return true;
}

/** Expire every win whose claim window has passed. Runs from the leader-locked sweep. */
export async function sweepExpiredSpinPlays(database: typeof Db, now = new Date()): Promise<number> {
  const due = await database
    .select({ id: spinPlays.id })
    .from(spinPlays)
    .where(and(eq(spinPlays.status, 'pending_claim'), lt(spinPlays.claimExpiresAt, now)))
    .limit(500);
  let expired = 0;
  for (const p of due) {
    if (await database.transaction((tx) => expireSpinPlay(tx, p.id))) expired += 1;
  }
  return expired;
}

/** Points this wheel has promised: wins waiting to be claimed plus the ones already claimed. */
export async function pointsCommitted(tx: Tx, wheelId: string): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`coalesce(sum(${spinWheelSegments.points}), 0)::int` })
    .from(spinPlays)
    .innerJoin(spinWheelSegments, eq(spinWheelSegments.id, spinPlays.segmentId))
    .where(
      and(
        eq(spinPlays.wheelId, wheelId),
        inArray(spinPlays.status, ['pending_claim', 'claimed']),
        eq(spinWheelSegments.rewardKind, 'points'),
      ),
    );
  return row?.n ?? 0;
}
