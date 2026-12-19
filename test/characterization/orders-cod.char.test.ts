/**
 * CHARACTERIZATION TESTS: order lifecycle, COD and QA backdoors (audit PAY-F11/F12, LED-F5).
 * Pin today's behaviour, defects included; rewrite deliberately when a phase fixes one.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { deliveryAgents, driverCashLedger, orderTransitions, orders, payments } from '@/db/schema/index.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { settleCodPaymentOnDelivery } from '@/shared/payments/settle-cod.js';
import {
  auth,
  createMoneyWorld,
  raceAll,
  orderRow,
  placeOrder,
  retailerPost,
  uniquePhone,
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

describe('LED-F5: COD collection is not reconciled with what was due', () => {
  async function codOrderWithDriver(world: MoneyWorld) {
    const driverId = newId(IdPrefix.Driver);
    await db.insert(deliveryAgents).values({ id: driverId, phone: uniquePhone(), name: 'Kit Driver' });
    const { orderId } = await placeOrder(world, { paymentMethod: 'cod' });
    await db.update(orders).set({ assignedAgentId: driverId }).where(eq(orders.id, orderId));
    const pay = await db.query.payments.findFirst({ where: eq(payments.orderId, orderId) });
    return { orderId, driverId, due: pay!.amountPaise };
  }

  it('a collected amount of 0 settles the payment as succeeded and writes no ledger row', async () => {
    const world = await createMoneyWorld(app);
    const { orderId, due } = await codOrderWithDriver(world);
    expect(due).toBeGreaterThan(0);
    const out = await settleCodPaymentOnDelivery(db, { orderId, collectedPaise: 0 });
    expect(out?.codCollectedPaise).toBe(0);
    const pay = await db.query.payments.findFirst({ where: eq(payments.orderId, orderId) });
    expect(pay!.status).toBe('succeeded');
    const ledger = await db.select().from(driverCashLedger).where(eq(driverCashLedger.orderId, orderId));
    expect(ledger).toHaveLength(0);
  });

  it('a short collection settles the FULL payment; the ledger records only what was handed in', async () => {
    const world = await createMoneyWorld(app);
    const { orderId, due } = await codOrderWithDriver(world);
    await settleCodPaymentOnDelivery(db, { orderId, collectedPaise: 100 });
    const pay = await db.query.payments.findFirst({ where: eq(payments.orderId, orderId) });
    expect(pay!.status).toBe('succeeded');
    expect(pay!.amountPaise).toBe(due); // still the full amount
    const ledger = await db.select().from(driverCashLedger).where(eq(driverCashLedger.orderId, orderId));
    expect(ledger.map((l) => [l.entryKind, l.amountPaise])).toEqual([['collected', 100]]); // no shortfall entry
  });
});

describe('PAY-F6: order transitions are read-then-write, not compare-and-swap', () => {
  it('concurrent accepts all succeed and each writes its own transition row', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    const { fulfilled } = await raceAll(8, () => retailerPost(world, orderId, 'accept'));
    const wins = fulfilled.filter((r) => r.statusCode === 200).length;
    expect(wins).toBeGreaterThan(1); // a correct funnel would let exactly one through
    const accepted = (await db.select().from(orderTransitions).where(eq(orderTransitions.orderId, orderId))).filter(
      (t) => t.toStatus === 'accepted',
    );
    expect(accepted.length).toBe(wins);
  });
});
