/**
 * CHARACTERIZATION TESTS: order lifecycle and QA backdoors (audit PAY-F11/F12). The COD collection
 * and funnel-concurrency findings (LED-F5, PAY-F6) moved to test/order-cod.test.ts and order-funnel.test.ts.
 * Pin today's behaviour, defects included; rewrite deliberately when a phase fixes one.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { orders } from '@/db/schema/index.js';
import {
  auth,
  createMoneyWorld,
  raceAll,
  orderRow,
  placeOrder,
  retailerPost,
  type MoneyWorld,
} from '../helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

/** accept → pack → handover → depart, stopping just before the delivery OTP is asked for. */
async function outForDelivery(world: MoneyWorld, orderId: string) {
  await retailerPost(world, orderId, 'accept');
  await retailerPost(world, orderId, 'pack');
  await retailerPost(world, orderId, 'handover', { agentName: 'Kit Agent', agentPhone: '+911111111112' });
  await retailerPost(world, orderId, 'depart');
}

describe('PAY-F11: the delivery OTP is the only proof of handover (backdoors removed)', () => {
  it("'1111' no longer delivers an order whose real OTP is something else", async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    await outForDelivery(world, orderId);
    const real = (await orderRow(orderId)).deliveryOtp;
    expect(real).toBeTruthy();
    expect(real).not.toBe('1111');
    const res = await retailerPost(world, orderId, 'mark-delivered', { otp: '1111' });
    expect(res.statusCode).toBe(403);
    expect((await orderRow(orderId)).status).toBe('out_for_delivery');
  });

  it('the real OTP still delivers', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    await outForDelivery(world, orderId);
    const real = (await orderRow(orderId)).deliveryOtp!;
    const res = await retailerPost(world, orderId, 'mark-delivered', { otp: real });
    expect(res.statusCode).toBe(200);
    expect((await orderRow(orderId)).status).toBe('delivered');
  });

  it('an order with no stored OTP cannot be delivered by ANY submitted value', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    await outForDelivery(world, orderId);
    await db.update(orders).set({ deliveryOtp: null }).where(eq(orders.id, orderId));
    for (const otp of ['wxyz', '1111', 'null', '000000']) {
      const res = await retailerPost(world, orderId, 'mark-delivered', { otp });
      expect(res.statusCode).toBe(403);
    }
    // And with no OTP in the body at all the request is invalid before it gets that far.
    expect((await retailerPost(world, orderId, 'mark-delivered', {})).statusCode).toBe(422);
    expect((await orderRow(orderId)).status).toBe('out_for_delivery');
  });
});

describe('PAY-F12: no simulated-money endpoints in the runtime app', () => {
  it('there is no admin route that places an order with a declared payment outcome', async () => {
    const world = await createMoneyWorld(app);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/test-orders',
      headers: auth(world.adminToken),
      payload: {
        storeId: world.storeId,
        consumerId: world.consumerId,
        items: [{ variantId: world.variantId, qty: 1 }],
        deliveryMethod: 'standard',
        paymentMethod: 'upi',
        paymentOutcome: 'succeeded',
        addressId: world.addressId,
      },
    });
    expect(res.statusCode).toBe(404);
  });

  it('there is no admin route that mints a test consumer', async () => {
    const world = await createMoneyWorld(app);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/consumers/test',
      headers: auth(world.adminToken),
      payload: {},
    });
    expect(res.statusCode).toBe(404);
  });
});
