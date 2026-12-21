/**
 * Phase 3.6 — repair of money the pre-atomic lifecycle left stranded (audit LED-F6, PAY-F13, LED-F12).
 * Each scenario rebuilds the exact state the old swallowed-error paths left behind, then proves the
 * repair fixes it through the live code, once, and that a dry run changes nothing.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import {
  consumerLoyalty,
  driverCashLedger,
  orders,
  payments,
  refunds,
} from '@/db/schema/index.js';
import { repairStrandedOrderMoney } from '@/shared/orders/repair-money.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import {
  auth,
  captureGatewayPayment,
  createMoneyWorld,
  data,
  driveToDelivered,
  orderRow,
  placeOrder,
  type MoneyWorld,
} from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
let world: MoneyWorld;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

/** What the old code left: the order is `cancelled` and nothing else happened. */
async function strandCancelled(orderId: string) {
  await db.update(orders).set({ status: 'cancelled' }).where(eq(orders.id, orderId));
}

const refundsOf = (orderId: string) => db.select().from(refunds).where(eq(refunds.orderId, orderId));
const only = <T extends { orderId: string }>(rows: T[], orderId: string) => rows.filter((r) => r.orderId === orderId);

describe('delivered COD whose payment never settled', () => {
  async function strandedCod() {
    world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, { paymentMethod: 'cod' });
    await driveToDelivered(world, orderId);
    // Re-create the old failure: delivery committed, the swallowed settle never ran.
    const [pay] = await db.select().from(payments).where(eq(payments.orderId, orderId));
    await db
      .update(payments)
      .set({ status: 'pending', settledAt: null, gatewayRef: null })
      .where(eq(payments.id, pay!.id));
    await db.update(orders).set({ codCollectedPaise: 0 }).where(eq(orders.id, orderId));
    await db.delete(driverCashLedger).where(eq(driverCashLedger.orderId, orderId));
    return { orderId, paymentId: pay!.id, due: pay!.amountPaise };
  }

  it('a dry run reports it and changes nothing', async () => {
    const { orderId } = await strandedCod();
    const report = await repairStrandedOrderMoney(db, { dryRun: true });
    expect(only(report.codSettled, orderId)).toHaveLength(1);
    const pay = await db.query.payments.findFirst({ where: eq(payments.orderId, orderId) });
    expect(pay!.status).toBe('pending');
    expect((await orderRow(orderId)).codCollectedPaise).toBe(0);
  });

  it('settles the payment at the amount due, writes NO driver liability, and is idempotent', async () => {
    const { orderId, due } = await strandedCod();
    const report = await repairStrandedOrderMoney(db, { dryRun: false });
    expect(only(report.codSettled, orderId)).toEqual([
      expect.objectContaining({ orderId, amountPaise: due }),
    ]);
    const pay = await db.query.payments.findFirst({ where: eq(payments.orderId, orderId) });
    expect(pay).toMatchObject({ status: 'succeeded', amountPaise: due });
    expect(pay!.gatewayRef).toMatch(/^COD-/);
    expect((await orderRow(orderId)).codCollectedPaise).toBe(due);
    // When the cash was really handed over is unknowable now; do not invent a driver debt.
    expect(await db.select().from(driverCashLedger).where(eq(driverCashLedger.orderId, orderId))).toHaveLength(0);

    const again = await repairStrandedOrderMoney(db, { dryRun: false });
    expect(only(again.codSettled, orderId)).toHaveLength(0);
  });
});

describe('cancelled and paid, but never refunded', () => {
  it('creates the refund for what was actually paid, once', async () => {
    world = await createMoneyWorld(app);
    const { orderId, order } = await placeOrder(world, { paymentMethod: 'upi' });
    await strandCancelled(orderId);
    expect(await refundsOf(orderId)).toHaveLength(0);

    const dry = await repairStrandedOrderMoney(db, { dryRun: true });
    expect(only(dry.cancelRefunds, orderId)).toHaveLength(1);
    expect(await refundsOf(orderId)).toHaveLength(0); // dry run is a true dry run

    const report = await repairStrandedOrderMoney(db, { dryRun: false });
    expect(only(report.cancelRefunds, orderId)).toEqual([
      expect.objectContaining({ orderId, totalRefundPaise: order.grandTotalPaise }),
    ]);
    const made = await refundsOf(orderId);
    expect(made).toHaveLength(1);
    expect(made[0]!.totalRefundPaise).toBe(order.grandTotalPaise);

    const again = await repairStrandedOrderMoney(db, { dryRun: false });
    expect(only(again.cancelRefunds, orderId)).toHaveLength(0);
    expect(await refundsOf(orderId)).toHaveLength(1);
  });

  it('leaves an order that was cancelled correctly alone', async () => {
    world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, { paymentMethod: 'upi' });
    const { cancelOrder } = await import('@/shared/orders/cancel.js');
    await cancelOrder(db, { orderId, actorType: 'consumer', actorId: world.consumerId, reason: 'x' });
    const before = await refundsOf(orderId);
    const report = await repairStrandedOrderMoney(db, { dryRun: false });
    expect(only(report.cancelRefunds, orderId)).toHaveLength(0);
    expect(await refundsOf(orderId)).toHaveLength(before.length);
  });
});

describe('cancelled, points redeemed, never given back', () => {
  it('restores the points once', async () => {
    world = await createMoneyWorld(app);
    await db
      .insert(consumerLoyalty)
      .values({ id: newId(IdPrefix.LoyaltyAccount), consumerId: world.consumerId, balancePoints: 5_000 })
      .onConflictDoUpdate({ target: consumerLoyalty.consumerId, set: { balancePoints: 5_000 } });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/consumer/checkout',
      headers: auth(world.consumerToken),
      payload: {
        storeId: world.storeId,
        items: [{ variantId: world.variantId, qty: 1 }],
        deliveryMethod: 'standard',
        paymentMethod: 'cod',
        addressId: world.addressId,
        pointsToRedeem: 100,
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    const orderId = (data(res) as { orderId: string }).orderId;
    await strandCancelled(orderId);
    const balance = async () =>
      (await db.query.consumerLoyalty.findFirst({ where: eq(consumerLoyalty.consumerId, world.consumerId) }))!.balancePoints;
    expect(await balance()).toBe(4_900);

    const dry = await repairStrandedOrderMoney(db, { dryRun: true });
    expect(only(dry.pointsRestored.map((p) => ({ ...p, orderId: p.orderId })), orderId)).toHaveLength(1);
    expect(await balance()).toBe(4_900);

    await repairStrandedOrderMoney(db, { dryRun: false });
    expect(await balance()).toBe(5_000);
    await repairStrandedOrderMoney(db, { dryRun: false });
    expect(await balance()).toBe(5_000);
  });
});

// The capture helper is part of the kit's surface; referencing it keeps the import honest if the
// UPI scenarios above are later split into their own file.
void captureGatewayPayment;
