/**
 * Gift-card redemption — redeem-to-wallet model. A gift card carries a balance
 * pre-assigned to one consumer; redeeming credits that balance into the consumer's
 * wallet (a `gift_card_credit` transaction) and zeroes the card. The funds are then
 * spent like any wallet balance at checkout — gift cards are never a direct tender.
 *
 * Single transaction: claim the card (CAS on balance, so a double-redeem can't
 * double-credit) then credit the wallet through the one wallet choke-point.
 */
import { and, eq } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { giftCards } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { consumerActor } from '@/shared/ledger/actor.js';
import { istDate } from '@/shared/time/ist.js';
import { applyWalletDelta } from './apply-delta.js';

export type RedeemGiftCardResult = {
  giftCardId: string;
  creditedPaise: number;
  walletBalancePaise: number;
};

export async function redeemGiftCard(
  database: typeof Db,
  input: { consumerId: string; code: string },
): Promise<RedeemGiftCardResult> {
  // Codes are stored uppercase (see admin issueGiftCard); normalize the input so redemption
  // is case-insensitive and consistent with referral-code handling.
  const code = input.code.trim().toUpperCase();
  return database.transaction(async (tx) => {
    const card = await tx.query.giftCards.findFirst({
      where: eq(giftCards.code, code),
    });
    // Unknown code, or a card belonging to someone else — same opaque error either
    // way so a consumer can't probe which codes exist.
    if (!card || card.consumerId !== input.consumerId) {
      throw new AppError(404, ErrorCode.GiftCardInvalid, 'Gift card not found');
    }

    // expiresOn is a calendar DATE ('YYYY-MM-DD'), so "today" is the shop's calendar day (IST), not UTC's:
    // between 00:00 and 05:30 IST the UTC date is still yesterday and a card valid today would look expired.
    const today = istDate(new Date());
    if (card.expiresOn < today) {
      throw new AppError(409, ErrorCode.GiftCardExpired, 'Gift card has expired');
    }

    if (card.balancePaise <= 0) {
      throw new AppError(409, ErrorCode.GiftCardAlreadyRedeemed, 'Gift card already redeemed');
    }

    const creditedPaise = card.balancePaise;

    // Claim atomically: zero the balance only if it still matches what we read.
    // Zero rows updated ⇒ a concurrent redeem won the race.
    const [claimed] = await tx
      .update(giftCards)
      .set({ balancePaise: 0 })
      .where(and(eq(giftCards.id, card.id), eq(giftCards.balancePaise, creditedPaise)))
      .returning({ id: giftCards.id });
    if (!claimed) {
      throw new AppError(409, ErrorCode.GiftCardAlreadyRedeemed, 'Gift card already redeemed');
    }

    // The key is the card's, so a replay can never credit a second time even past the claim above.
    const movement = await applyWalletDelta(tx, {
      consumerId: input.consumerId,
      deltaPaise: creditedPaise,
      kind: 'gift_card_credit',
      actor: consumerActor(input.consumerId),
      idempotencyKey: `giftcard:${card.id}:redeem`,
      refGiftCardId: card.id,
      note: `Gift card ${card.code} redeemed`,
    });
    return { giftCardId: card.id, creditedPaise, walletBalancePaise: movement!.balanceAfterPaise };
  });
}
