/**
 * Phase 7.4: a once-per-customer coupon cannot be used twice by orders placed at the same moment, and an order
 * cancelled before delivery gives its coupon use back (once).
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { orders, promotionConsumerUsage, promotionRedemptions, promotions } from '@/db/schema/index.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { cancelOrder } from '@/shared/orders/cancel.js';
import { restorePromotionUseOnCancel } from '@/shared/promotions/restore-redemptions.js';
import { auth, createMoneyWorld, data, raceAll, type MoneyWorld } from './helpers/money-kit.js';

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
async function makeCoupon(opts: { perConsumerLimit?: number | null; totalUses?: number | null } = {}) {
  const name = `ONCE${Date.now().toString(36).toUpperCase()}${++seq}`;
  const id = newId(IdPrefix.Promotion);
  await db.insert(promotions).values({
    id,
    name,
    mechanism: 'coupon',
    discountType: 'flat_amount',
    issuerType: 'admin',
    appliedTo: 'coupon',
    scope: {},
    config: { amountPaise: 5_000 },
    perConsumerLimit: opts.perConsumerLimit === undefined ? 1 : opts.perConsumerLimit,
    totalUses: opts.totalUses ?? null,
    status: 'active',
    validFrom: new Date(Date.now() - 86_400_000),
    validUntil: new Date(Date.now() + 86_400_000),
  });
  return { id, code: name };
}

const checkout = (w: MoneyWorld, couponCode: string, key: string) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/consumer/checkout',
    headers: auth(w.consumerToken),
    payload: {
      storeId: w.storeId,
      items: [{ variantId: w.variantId, qty: 1 }],
      deliveryMethod: 'standard',
      paymentMethod: 'cod',
      addressId: w.addressId,
      couponCode,
      idempotencyKey: key,
    },
  });

const usageOf = async (promotionId: string, consumerId: string) =>
  (await db.query.promotionConsumerUsage.findFirst({
    where: and(eq(promotionConsumerUsage.promotionId, promotionId), eq(promotionConsumerUsage.consumerId, consumerId)),
  }))?.useCount ?? 0;
const redeemedOf = async (promotionId: string) =>
  (await db.query.promotions.findFirst({ where: eq(promotions.id, promotionId) }))!.redeemedCount;

describe('per-consumer coupon limit', () => {
  it('two orders placed at once with different keys: exactly one gets the once-per-customer coupon', async () => {
    const w = await createMoneyWorld(app, { stock: 20 });
    const coupon = await makeCoupon();
    const { fulfilled } = await raceAll(2, (i) => checkout(w, coupon.code, `race-${coupon.id}-${i}`));
    const placed = fulfilled.filter((r) => r.statusCode === 200);
    // The loser either fails or is placed without the coupon, but never with it.
    const withCoupon = await db
      .select({ id: orders.id, couponPaise: orders.couponPaise })
      .from(orders)
      .where(eq(orders.consumerId, w.consumerId));
    expect(withCoupon.filter((o) => o.couponPaise > 0)).toHaveLength(1);
    expect(placed.length).toBeGreaterThanOrEqual(1);
    expect(await usageOf(coupon.id, w.consumerId)).toBe(1);
    expect(await redeemedOf(coupon.id)).toBe(1);
  });
});

describe('a cancelled order gives its coupon back', () => {
  it('before delivery: capacity, the customer\'s use and the redemption are restored, once', async () => {
    const w = await createMoneyWorld(app, { stock: 20 });
    const coupon = await makeCoupon();
    const first = await checkout(w, coupon.code, `give-${coupon.id}-1`);
    expect(first.statusCode, first.body).toBe(200);
    const orderId = (data(first) as { orderId: string }).orderId;
    expect(await usageOf(coupon.id, w.consumerId)).toBe(1);

    // The coupon is spent: a second order cannot use it.
    const blocked = await checkout(w, coupon.code, `give-${coupon.id}-2`);
    const blockedOrder = blocked.statusCode === 200 ? await db.query.orders.findFirst({ where: eq(orders.id, (data(blocked) as { orderId: string }).orderId) }) : null;
    expect(blockedOrder?.couponPaise ?? 0).toBe(0);

    await cancelOrder(db, { orderId, actorType: 'admin', actorId: w.adminId, reason: 'customer changed their mind' });
    expect(await usageOf(coupon.id, w.consumerId)).toBe(0);
    expect(await redeemedOf(coupon.id)).toBe(0);
    const [r] = await db.select().from(promotionRedemptions).where(eq(promotionRedemptions.orderId, orderId));
    expect(r!.restoredAt).not.toBeNull();
    // Running the restore again gives nothing back twice.
    expect(await db.transaction((tx) => restorePromotionUseOnCancel(tx, orderId))).toEqual({ restored: 0 });
    expect(await usageOf(coupon.id, w.consumerId)).toBe(0);

    // And the customer can use the coupon again.
    const again = await checkout(w, coupon.code, `give-${coupon.id}-3`);
    expect(again.statusCode, again.body).toBe(200);
    const o3 = await db.query.orders.findFirst({ where: eq(orders.id, (data(again) as { orderId: string }).orderId) });
    expect(o3!.couponPaise).toBeGreaterThan(0);
  });
});
