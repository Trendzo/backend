/**
 * Phase 3.4 — cancellation is one transaction (audit PAY-F13, LED-F12): the order is never
 * cancelled without the refund it owes, and redeemed points always come back.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const basisFault = vi.hoisted(() => ({ failNext: false }));
vi.mock('@/shared/refunds/refund-basis.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/shared/refunds/refund-basis.js')>();
  return {
    ...real,
    loadRefundBasis: async (...args: Parameters<typeof real.loadRefundBasis>) => {
      if (basisFault.failNext) {
        basisFault.failNext = false;
        throw new Error('refund basis unavailable');
      }
      return real.loadRefundBasis(...args);
    },
  };
});

import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import {
  auditLog,
  consumerLoyalty,
  loyaltyTransactions,
  orderTransitions,
  payments,
  refunds,
  variants,
} from '@/db/schema/index.js';
import { cancelOrder } from '@/shared/orders/cancel.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import {
  auth,
  captureGatewayPayment,
  createMoneyWorld,
  data,
  orderRow,
  placeOrder,
  raceAll,
  type MoneyWorld,
} from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

const balanceOf = async (consumerId: string) =>
  (await db.query.consumerLoyalty.findFirst({ where: eq(consumerLoyalty.consumerId, consumerId) }))?.balancePoints ?? 0;

async function giveLoyalty(w: MoneyWorld, points: number) {
  await db
    .insert(consumerLoyalty)
    .values({ id: newId(IdPrefix.LoyaltyAccount), consumerId: w.consumerId, balancePoints: points })
    .onConflictDoUpdate({ target: consumerLoyalty.consumerId, set: { balancePoints: points } });
}

/** Checkout with points applied (the kit's placeOrder has no points option). */
async function placeWithPoints(w: MoneyWorld, paymentMethod: 'upi' | 'cod', pointsToRedeem: number) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/consumer/checkout',
    headers: auth(w.consumerToken),
    payload: {
      storeId: w.storeId,
      items: [{ variantId: w.variantId, qty: 1 }],
      deliveryMethod: 'standard',
      paymentMethod,
      addressId: w.addressId,
      pointsToRedeem,
    },
  });
  expect(res.statusCode, res.body).toBe(200);
  const orderId = (data(res) as { orderId: string }).orderId;
  if (paymentMethod === 'upi') await captureGatewayPayment(orderId);
  return orderId;
}

const refundsOf = (orderId: string) => db.select().from(refunds).where(eq(refunds.orderId, orderId));
const cancelledRows = async (orderId: string) =>
  (await db.select().from(orderTransitions).where(eq(orderTransitions.orderId, orderId))).filter(
    (t) => t.toStatus === 'cancelled',
  );

describe('PAY-F13: the cancel and its refund are one atomic unit', () => {
  it('a refund that cannot be created rolls the whole cancel back, and a retry then succeeds', async () => {
    const w = await createMoneyWorld(app);
    const { orderId } = await placeOrder(w, { paymentMethod: 'upi' });
    const stockBefore = (await db.query.variants.findFirst({ where: eq(variants.id, w.variantId) }))!;

    basisFault.failNext = true;
    await expect(
      cancelOrder(db, { orderId, actorType: 'admin', actorId: w.adminId, reason: 'test' }),
    ).rejects.toThrow('refund basis unavailable');

    // Nothing leaked: the order is still live, its money untouched, its stock still reserved.
    expect((await orderRow(orderId)).status).not.toBe('cancelled');
    expect(await cancelledRows(orderId)).toHaveLength(0);
    expect(await refundsOf(orderId)).toHaveLength(0);
    expect((await db.query.payments.findFirst({ where: eq(payments.orderId, orderId) }))!.status).toBe('succeeded');
    const stockAfter = (await db.query.variants.findFirst({ where: eq(variants.id, w.variantId) }))!;
    expect(stockAfter.reserved).toBe(stockBefore.reserved);

    // The retry is the normal path: cancelled, refunded once.
    const res = await cancelOrder(db, { orderId, actorType: 'admin', actorId: w.adminId, reason: 'test' });
    expect(res.refundId).toBeTruthy();
    expect((await orderRow(orderId)).status).toBe('cancelled');
    expect(await refundsOf(orderId)).toHaveLength(1);
  });

  it('concurrent cancels (customer + admin): one wins, one refund, one cancelled row', async () => {
    const w = await createMoneyWorld(app);
    const { orderId } = await placeOrder(w, { paymentMethod: 'upi' });
    const { results } = await raceAll(4, (i) =>
      cancelOrder(db, {
        orderId,
        actorType: i % 2 ? 'consumer' : 'admin',
        actorId: i % 2 ? w.consumerId : w.adminId,
        reason: `race-${i}`,
      }),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results.filter((x) => x.status === 'rejected')) {
      expect((r as PromiseRejectedResult).reason).toMatchObject({ httpStatus: 409 });
    }
    expect(await refundsOf(orderId)).toHaveLength(1);
    expect(await cancelledRows(orderId)).toHaveLength(1);
  });

  it('a COD order cancelled before collection fails its pending payment and refunds nothing', async () => {
    const w = await createMoneyWorld(app);
    const { orderId } = await placeOrder(w, { paymentMethod: 'cod' });
    const res = await cancelOrder(db, { orderId, actorType: 'consumer', actorId: w.consumerId, reason: 'changed mind' });
    expect(res.refundId).toBeNull();
    const pay = await db.query.payments.findFirst({ where: eq(payments.orderId, orderId) });
    expect(pay).toMatchObject({ status: 'failed', failureCode: 'order_cancelled' });
  });
});

describe('admin cancel: the audit row commits with the cancel', () => {
  it('an in-transaction step that fails undoes the whole cancel, refund included', async () => {
    const w = await createMoneyWorld(app);
    const { orderId } = await placeOrder(w, { paymentMethod: 'upi' });
    await expect(
      cancelOrder(db, {
        orderId,
        actorType: 'admin',
        actorId: w.adminId,
        reason: 'x',
        inTx: async () => {
          throw new Error('audit write failed');
        },
      }),
    ).rejects.toThrow('audit write failed');
    expect((await orderRow(orderId)).status).not.toBe('cancelled');
    expect(await refundsOf(orderId)).toHaveLength(0);
  });

  it('POST /admin/orders/:id/cancel writes its audit row and the refund together', async () => {
    const w = await createMoneyWorld(app);
    const { orderId } = await placeOrder(w, { paymentMethod: 'upi' });
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${orderId}/cancel`,
      headers: auth(w.adminToken),
      payload: { reason: 'customer called' },
    });
    expect(res.statusCode, res.body).toBe(200);
    const rows = (await db.select().from(auditLog).where(eq(auditLog.resourceId, orderId))).filter(
      (r) => r.action === 'order.cancel',
    );
    expect(rows).toHaveLength(1);
    expect(await refundsOf(orderId)).toHaveLength(1);
  });
});

describe('LED-F12: redeemed points come back on EVERY cancel', () => {
  it('cancelling a COD order (no refund exists) restores the points it redeemed', async () => {
    const w = await createMoneyWorld(app);
    await giveLoyalty(w, 5_000);
    const orderId = await placeWithPoints(w, 'cod', 100);
    const placed = await orderRow(orderId);
    expect(placed.pointsRedeemedPaise).toBeGreaterThan(0);
    expect(await balanceOf(w.consumerId)).toBe(4_900);

    const res = await cancelOrder(db, { orderId, actorType: 'consumer', actorId: w.consumerId, reason: 'x' });
    expect(res.refundId).toBeNull(); // nothing was paid, so nothing is refunded...
    expect(await balanceOf(w.consumerId)).toBe(5_000); // ...but the points are not lost
  });

  it('cancelling a paid order restores the points exactly once, not once per mechanism', async () => {
    const w = await createMoneyWorld(app);
    await giveLoyalty(w, 5_000);
    const orderId = await placeWithPoints(w, 'upi', 100);
    expect(await balanceOf(w.consumerId)).toBe(4_900);

    const res = await cancelOrder(db, { orderId, actorType: 'consumer', actorId: w.consumerId, reason: 'x' });
    expect(res.refundId).toBeTruthy();
    expect(await balanceOf(w.consumerId)).toBe(5_000);
    const credits = (await db.select().from(loyaltyTransactions).where(eq(loyaltyTransactions.refOrderId, orderId))).filter(
      (t) => t.kind === 'refund_credit',
    );
    expect(credits.map((c) => c.points)).toEqual([100]);
  });

  it('a second cancel is refused and restores nothing more', async () => {
    const w = await createMoneyWorld(app);
    await giveLoyalty(w, 5_000);
    const orderId = await placeWithPoints(w, 'cod', 100);
    await cancelOrder(db, { orderId, actorType: 'consumer', actorId: w.consumerId, reason: 'x' });
    await expect(
      cancelOrder(db, { orderId, actorType: 'consumer', actorId: w.consumerId, reason: 'again' }),
    ).rejects.toMatchObject({ httpStatus: 409 });
    expect(await balanceOf(w.consumerId)).toBe(5_000);
  });

  it('an order that redeemed nothing restores nothing', async () => {
    const w = await createMoneyWorld(app);
    await giveLoyalty(w, 5_000);
    const { orderId } = await placeOrder(w, { paymentMethod: 'cod' });
    await cancelOrder(db, { orderId, actorType: 'consumer', actorId: w.consumerId, reason: 'x' });
    expect(await balanceOf(w.consumerId)).toBe(5_000);
  });
});
