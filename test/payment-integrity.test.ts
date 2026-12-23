/**
 * Money integrity the database now enforces (migration 0107), and the checkout ownership rules
 * (PAY-F14): an idempotency key never replays someone else's order, and an address id is not a
 * capability.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { buildApp } from '@/app.js';
import { env } from '@/config/env.js';
import { db, pool } from '@/db/client.js';
import { orders, payments, refundDisbursements, refunds } from '@/db/schema/index.js';
import { settleGatewayCapture } from '@/shared/payments/settle-gateway.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { auth, body, createMoneyWorld, data, placeOrder, raceAll } from './helpers/money-kit.js';
import { testGateway } from './support/test-gateway.js';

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

describe('replaying a group placement (what the app does after a timeout)', () => {
  const group = (world: Awaited<ReturnType<typeof createMoneyWorld>>, idempotencyKey: string) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/consumer/checkout/group',
      headers: auth(world.consumerToken),
      payload: {
        items: [{ variantId: world.variantId, qty: 1 }],
        deliveryMethod: 'standard',
        paymentMethod: 'upi',
        addressId: world.addressId,
        idempotencyKey,
      },
    });

  it('an unpaid cart replays WITH its checkout block, so the app reopens payment instead of showing success', async () => {
    const world = await createMoneyWorld(app);
    const key = `gk_replay_${Date.now()}`;
    const first = await group(world, key);
    expect(first.statusCode, first.body).toBe(200);
    expect(data(first).payment?.gatewayOrderId).toBeTruthy();

    const replay = await group(world, key);
    expect(replay.statusCode, replay.body).toBe(200);
    expect(data(replay).alreadyExisted).toBe(true);
    expect(data(replay).groupId).toBe(data(first).groupId);
    expect(data(replay).payment?.gatewayOrderId).toBe(data(first).payment.gatewayOrderId);
  });

  it('a cart that is already paid replays WITHOUT a checkout block — nothing left to pay', async () => {
    const world = await createMoneyWorld(app);
    const key = `gk_paid_${Date.now()}`;
    const first = await group(world, key);
    const gw = data(first).payment.gatewayOrderId as string;
    await settleGatewayCapture(db, { gatewayOrderId: gw, payment: testGateway.capture({ gatewayOrderId: gw }) });

    const replay = await group(world, key);
    expect(data(replay).alreadyExisted).toBe(true);
    expect(data(replay).payment).toBeUndefined();
  });
});

describe('POST /consumer/checkout/verify-payment', () => {
  const SECRET = 'test_key_secret_for_signatures';
  let previousSecret: string | undefined;
  beforeAll(() => {
    previousSecret = env.RAZORPAY_KEY_SECRET;
    (env as { RAZORPAY_KEY_SECRET?: string }).RAZORPAY_KEY_SECRET = SECRET; // the key id stays unset: still the test gateway
  });
  afterAll(() => {
    (env as { RAZORPAY_KEY_SECRET?: string }).RAZORPAY_KEY_SECRET = previousSecret;
  });

  const sign = (orderId: string, paymentId: string) => createHmac('sha256', SECRET).update(`${orderId}|${paymentId}`).digest('hex');
  const verify = (token: string, payload: object) =>
    app.inject({ method: 'POST', url: '/api/v1/consumer/checkout/verify-payment', headers: auth(token), payload });

  async function unpaidCheckout() {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, { awaitingPayment: true });
    const pay = (await db.query.payments.findFirst({ where: eq(payments.orderId, orderId) }))!;
    return { world, orderId, gatewayOrderId: pay.gatewayOrderId!, amountPaise: pay.amountPaise };
  }

  it('a correctly signed, really captured payment settles the order — and a replay is harmless', async () => {
    const c = await unpaidCheckout();
    const captured = testGateway.capture({ gatewayOrderId: c.gatewayOrderId, amountPaise: c.amountPaise });
    const payload = { razorpayOrderId: c.gatewayOrderId, razorpayPaymentId: captured.id, razorpaySignature: sign(c.gatewayOrderId, captured.id) };

    const res = await verify(c.world.consumerToken, payload);
    expect(res.statusCode, res.body).toBe(200);
    expect(data(res).verified).toBe(true);
    expect(data(res).orderIds).toContain(c.orderId);
    expect((await db.query.orders.findFirst({ where: eq(orders.id, c.orderId) }))!.status).not.toBe('pending');

    const again = await verify(c.world.consumerToken, payload);
    expect(again.statusCode).toBe(200);
  });

  it('a forged signature is refused and settles nothing', async () => {
    const c = await unpaidCheckout();
    const captured = testGateway.capture({ gatewayOrderId: c.gatewayOrderId, amountPaise: c.amountPaise });
    const res = await verify(c.world.consumerToken, {
      razorpayOrderId: c.gatewayOrderId,
      razorpayPaymentId: captured.id,
      razorpaySignature: 'f'.repeat(64),
    });
    expect(res.statusCode).toBe(400);
    expect((await db.query.orders.findFirst({ where: eq(orders.id, c.orderId) }))!.status).toBe('pending');
  });

  it('a valid signature for a payment the gateway has no record of is not taken on the client\'s word', async () => {
    const c = await unpaidCheckout();
    const res = await verify(c.world.consumerToken, {
      razorpayOrderId: c.gatewayOrderId,
      razorpayPaymentId: 'pay_not_at_the_gateway',
      razorpaySignature: sign(c.gatewayOrderId, 'pay_not_at_the_gateway'),
    });
    expect(res.statusCode).toBe(409);
    expect((await db.query.orders.findFirst({ where: eq(orders.id, c.orderId) }))!.status).toBe('pending');
  });

  it("another customer's gateway order is refused (403), whatever the signature says", async () => {
    const c = await unpaidCheckout();
    const stranger = await createMoneyWorld(app);
    const captured = testGateway.capture({ gatewayOrderId: c.gatewayOrderId, amountPaise: c.amountPaise });
    const res = await verify(stranger.consumerToken, {
      razorpayOrderId: c.gatewayOrderId,
      razorpayPaymentId: captured.id,
      razorpaySignature: sign(c.gatewayOrderId, captured.id),
    });
    expect(res.statusCode).toBe(403);
    expect((await db.query.orders.findFirst({ where: eq(orders.id, c.orderId) }))!.status).toBe('pending');
  });

  it('an unknown gateway order is a 404', async () => {
    const world = await createMoneyWorld(app);
    const res = await verify(world.consumerToken, { razorpayOrderId: 'order_nobody', razorpayPaymentId: 'pay_x', razorpaySignature: 'a'.repeat(64) });
    expect(res.statusCode).toBe(404);
  });
});
