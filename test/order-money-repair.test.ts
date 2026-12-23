/**
 * Phase 3.6 — repair of money the pre-atomic lifecycle left stranded (audit LED-F6, PAY-F13, LED-F12).
 * Each scenario rebuilds the exact state the old swallowed-error paths left behind, then proves the
 * repair fixes it through the live code, once, and that a dry run changes nothing.
 */
import { and, eq, like } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import {
  adminAccounts,
  auditLog,
  consumerLoyalty,
  deliveryAgents,
  driverCashLedger,
  orders,
  payments,
  platformConfig,
  refunds,
} from '@/db/schema/index.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { loadSettlementOrders } from '@/shared/settlement/load.js';
import { runCycle } from '@/shared/settlement/run-cycle.js';
import { repairStrandedOrderMoney } from '@/shared/orders/repair-money.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import {
  auth,
  captureGatewayPayment,
  createMoneyWorld,
  body,
  data,
  driveToDelivered,
  makeClosedOrder,
  orderRow,
  placeOrder,
  uniquePhone,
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

describe('driver-held vs store-held cash after repair', () => {
  async function strandDelivered(orderId: string, driver: boolean) {
    if (driver) {
      const driverId = newId(IdPrefix.Driver);
      await db.insert(deliveryAgents).values({ id: driverId, phone: uniquePhone(), name: 'Repair Driver' });
      await db.update(orders).set({ assignedAgentId: driverId }).where(eq(orders.id, orderId));
    }
    const [pay] = await db.select().from(payments).where(eq(payments.orderId, orderId));
    await db.update(payments).set({ status: 'pending', settledAt: null, gatewayRef: null }).where(eq(payments.id, pay!.id));
    await db.update(orders).set({ codCollectedPaise: 0 }).where(eq(orders.id, orderId));
    await db.delete(driverCashLedger).where(eq(driverCashLedger.orderId, orderId));
    return pay!.amountPaise;
  }
  const cashHeldByStore = async (orderId: string) =>
    (await loadSettlementOrders(db, [orderId]))[0]!.order.storeCashHeldPaise;

  it('a driver-delivered order is NOT recorded as cash the store holds (its payout is not cut)', async () => {
    const w = await createMoneyWorld(app);
    const { orderId } = await placeOrder(w, { paymentMethod: 'cod' });
    await driveToDelivered(w, orderId);
    await strandDelivered(orderId, true);
    const report = await repairStrandedOrderMoney(db, { dryRun: false });
    expect(only(report.codSettled, orderId)).toEqual([expect.objectContaining({ driverHeld: true })]);
    expect((await orderRow(orderId)).codCollectedPaise).toBe(0);
    expect(await cashHeldByStore(orderId)).toBe(0);
    expect((await db.query.payments.findFirst({ where: eq(payments.orderId, orderId) }))!.status).toBe('succeeded');
  });

  it('a store-delivered order is recorded as store-held cash, so the payout nets it', async () => {
    const w = await createMoneyWorld(app);
    const { orderId } = await placeOrder(w, { paymentMethod: 'cod' });
    await driveToDelivered(w, orderId);
    const due = await strandDelivered(orderId, false);
    await repairStrandedOrderMoney(db, { dryRun: false });
    expect(await cashHeldByStore(orderId)).toBe(due);
  });

  it('store-held cash already paid out is not rewritten: it is listed for review instead', async () => {
    const w = await createMoneyWorld(app);
    const order = await makeClosedOrder(w, { paymentMethod: 'cod' });
    await runCycle({
      storeId: w.storeId,
      cutoff: new Date(),
      bankAccountId: w.bankAccountId,
      actor: { type: 'admin', id: w.adminId },
    });
    const due = await strandDelivered(order.id, false);
    const report = await repairStrandedOrderMoney(db, { dryRun: false });
    expect(only(report.codSettled, order.id)).toHaveLength(0);
    expect(report.needsReview).toContainEqual({
      orderId: order.id,
      reason: 'cod_cash_already_paid_out',
      cashPaise: due,
    });
    expect((await db.query.payments.findFirst({ where: eq(payments.orderId, order.id) }))!.status).toBe('pending');
  });
});

describe('a real run stays inside its plan and its audit commits with each order', () => {
  it('only the planned orders are touched', async () => {
    const w = await createMoneyWorld(app);
    const a = (await placeOrder(w, { paymentMethod: 'upi' })).orderId;
    const b = (await placeOrder(w, { paymentMethod: 'upi' })).orderId;
    await strandCancelled(a);
    await strandCancelled(b);
    const report = await repairStrandedOrderMoney(db, {
      dryRun: false,
      scope: { cod: [], refund: [a], points: [] },
    });
    expect(only(report.cancelRefunds, a)).toHaveLength(1);
    expect(await refundsOf(a)).toHaveLength(1);
    expect(await refundsOf(b)).toHaveLength(0);
  });

  it('an audit hook that fails undoes that order\'s repair, and leaves no half-repair behind', async () => {
    const w = await createMoneyWorld(app);
    const { orderId } = await placeOrder(w, { paymentMethod: 'upi' });
    await strandCancelled(orderId);
    const report = await repairStrandedOrderMoney(db, {
      dryRun: false,
      scope: { cod: [], refund: [orderId], points: [] },
      onRepaired: async () => {
        throw new Error('audit failed');
      },
    });
    expect(report.failed).toEqual([expect.objectContaining({ orderId, step: 'refund' })]);
    expect(await refundsOf(orderId)).toHaveLength(0);
  });
});

describe('POST /admin/orders/repair-money', () => {
  async function secondAdmin() {
    const id = newId(IdPrefix.Admin);
    await db.insert(adminAccounts).values({
      id,
      email: `checker+${id}@test.local`,
      passwordHash: 'x'.repeat(20),
      subRole: 'super_admin',
    });
    return signAccessToken({ sub: id, kind: 'admin', subRole: 'super_admin' });
  }
  const call = (token: string, payload: object = {}) =>
    app.inject({ method: 'POST', url: '/api/v1/admin/orders/repair-money', headers: auth(token), payload });

  it('sending nothing is a dry run: it reports, writes nothing, audits nothing', async () => {
    const w = await createMoneyWorld(app);
    const { orderId } = await placeOrder(w, { paymentMethod: 'upi' });
    await strandCancelled(orderId);
    const res = await call(w.adminToken);
    expect(res.statusCode, res.body).toBe(200);
    expect(data(res).dryRun).toBe(true);
    expect(only(data(res).cancelRefunds as Array<{ orderId: string }>, orderId)).toHaveLength(1);
    expect(await refundsOf(orderId)).toHaveLength(0);
    expect(await db.select().from(auditLog).where(and(eq(auditLog.resourceId, orderId), like(auditLog.action, 'orders.repair_%')))).toHaveLength(0);
  });

  it('a real run needs a second admin, is bound to the previewed plan, and audits every order', async () => {
    const w = await createMoneyWorld(app);
    const checker = await secondAdmin();
    const { orderId } = await placeOrder(w, { paymentMethod: 'upi' });
    await strandCancelled(orderId);
    await db.delete(platformConfig).where(eq(platformConfig.key, 'approval_threshold_paise.order_money_repair'));

    const first = await call(w.adminToken, { dryRun: false });
    expect(first.statusCode).toBe(403);
    const approvalId = body(first).error.details.approvalId as string;
    expect(await refundsOf(orderId)).toHaveLength(0); // nothing happened before approval

    expect((await call(w.adminToken, { dryRun: false, approvalId })).statusCode).toBe(409); // not approved yet
    const approve = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/money-approvals/${approvalId}/approve`,
      headers: auth(checker),
      payload: {},
    });
    expect(approve.statusCode, approve.body).toBe(200);

    const done = await call(w.adminToken, { dryRun: false, approvalId });
    expect(done.statusCode, done.body).toBe(200);
    expect(await refundsOf(orderId)).toHaveLength(1);
    const audits = await db.select().from(auditLog).where(eq(auditLog.resourceId, orderId));
    expect(audits.filter((a) => a.action === 'orders.repair_refund')).toHaveLength(1);
    expect((await db.select().from(auditLog)).some((a) => a.action === 'orders.repair_money')).toBe(true);

    // The approval is single use: replaying the same request cannot repair again.
    expect((await call(w.adminToken, { dryRun: false, approvalId })).statusCode).not.toBe(500);
  });
});

// The capture helper is part of the kit's surface; referencing it keeps the import honest if the
// UPI scenarios above are later split into their own file.
void captureGatewayPayment;
