/**
 * Money integrity the database now enforces (migration 0107), and the checkout ownership rules
 * (PAY-F14): an idempotency key never replays someone else's order, and an address id is not a
 * capability.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { orders, payments, refundDisbursements, refunds } from '@/db/schema/index.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { auth, body, createMoneyWorld, data, placeOrder, raceAll } from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('database integrity', () => {
  it('two payment rows cannot share a gateway reference', async () => {
    const world = await createMoneyWorld(app);
    const a = await placeOrder(world, {});
    const b = await placeOrder(world, {});
    const payA = (await db.query.payments.findFirst({ where: eq(payments.orderId, a.orderId) }))!;
    await expect(
      db.update(payments).set({ gatewayRef: payA.gatewayRef }).where(eq(payments.orderId, b.orderId)),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('a refund or refund leg of zero rupees is refused', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    await expect(
      db.insert(refunds).values({ id: newId(IdPrefix.Refund), orderId, totalRefundPaise: 0, status: 'processing', reason: 't' }),
    ).rejects.toMatchObject({ code: '23514' });

    const refundId = newId(IdPrefix.Refund);
    await db.insert(refunds).values({ id: refundId, orderId, totalRefundPaise: 100, status: 'processing', reason: 't' });
    await expect(
      db.insert(refundDisbursements).values({
        id: newId(IdPrefix.RefundDisbursement),
        refundId,
        destination: 'wallet',
        sourcePaymentId: null,
        amountPaise: 0,
        status: 'pending',
      }),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('checkout ownership', () => {
  const checkout = (world: Awaited<ReturnType<typeof createMoneyWorld>>, payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/consumer/checkout',
      headers: auth(world.consumerToken),
      payload: {
        storeId: world.storeId,
        items: [{ variantId: world.variantId, qty: 1 }],
        deliveryMethod: 'standard',
        paymentMethod: 'cod',
        addressId: world.addressId,
        ...payload,
      },
    });

  it("another customer's idempotency key is a conflict — it never replays their order", async () => {
    const alice = await createMoneyWorld(app);
    const bob = await createMoneyWorld(app);
    const key = `ik_shared_${Date.now()}`;

    const first = await checkout(alice, { idempotencyKey: key });
    expect(first.statusCode, first.body).toBe(200);

    const stolen = await checkout(bob, { idempotencyKey: key });
    expect(stolen.statusCode).toBe(409);
    expect(body(stolen).error.code).toBe('idempotency_conflict');
    // Nothing of Alice's came back, and Bob has no order.
    expect(stolen.body).not.toContain(data(first).orderId);
    expect(await db.query.orders.findMany({ where: eq(orders.consumerId, bob.consumerId) })).toHaveLength(0);
  });

  it('the same customer replaying their own key gets their own order back, once, even under a race', async () => {
    const alice = await createMoneyWorld(app);
    const key = `ik_replay_${Date.now()}`;
    const r = await raceAll(5, () => checkout(alice, { idempotencyKey: key }));
    expect(r.rejected).toEqual([]);
    const ids = new Set(r.fulfilled.filter((x) => x.statusCode === 200).map((x) => data(x).orderId));
    expect(ids.size).toBe(1);
    expect(await db.query.orders.findMany({ where: eq(orders.consumerId, alice.consumerId) })).toHaveLength(1);
  });

  it("someone else's address id is not found, and a stranger's address never reaches an order", async () => {
    const alice = await createMoneyWorld(app);
    const bob = await createMoneyWorld(app);
    const res = await checkout(bob, { addressId: alice.addressId });
    expect(res.statusCode).toBe(404);
    expect(await db.query.orders.findMany({ where: eq(orders.consumerId, bob.consumerId) })).toHaveLength(0);
  });
});
