/**
 * An order cancelled before it was delivered gives back what it used: the promotion's capacity, the
 * customer's own use of it and a single-use voucher, so the coupon is not lost to an order that never
 * happened. Runs in the cancellation transaction, next to the points restore.
 *
 * A group of orders shares one cart coupon, redeemed once against the group's first order. It is given
 * back only when every order of the group is cancelled; while a sibling is still alive the discount is
 * still being used. Each redemption row is claimed once through `restored_at`, so running this twice
 * restores nothing the second time.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { orders, promotionConsumerUsage, promotionRedemptions, promotions, voucherCodes } from '@/db/schema/index.js';
import type { Tx } from '@/shared/db/executor.js';

export async function restorePromotionUseOnCancel(tx: Tx, orderId: string): Promise<{ restored: number }> {
  const [order] = await tx.select({ groupId: orders.groupId }).from(orders).where(eq(orders.id, orderId));
  if (!order) return { restored: 0 };

  const family = await tx.select({ id: orders.id, status: orders.status }).from(orders).where(eq(orders.groupId, order.groupId));
  if (family.some((o) => o.status !== 'cancelled')) return { restored: 0 };

  const used = await tx
    .update(promotionRedemptions)
    .set({ restoredAt: new Date() })
    .where(and(inArray(promotionRedemptions.orderId, family.map((o) => o.id)), isNull(promotionRedemptions.restoredAt)))
    .returning();
  for (const r of used) {
    await tx
      .update(promotions)
      .set({ redeemedCount: sql`greatest(${promotions.redeemedCount} - 1, 0)` })
      .where(eq(promotions.id, r.promotionId));
    await tx
      .update(promotionConsumerUsage)
      .set({ useCount: sql`greatest(${promotionConsumerUsage.useCount} - 1, 0)` })
      .where(and(eq(promotionConsumerUsage.promotionId, r.promotionId), eq(promotionConsumerUsage.consumerId, r.consumerId)));
    if (r.voucherCodeId) {
      await tx
        .update(voucherCodes)
        .set({ redeemedCount: sql`greatest(${voucherCodes.redeemedCount} - 1, 0)` })
        .where(eq(voucherCodes.id, r.voucherCodeId));
    }
  }
  return { restored: used.length };
}
