/**
 * Phase 3.2 / 3.5 — COD cash is settled by the order funnel, inside the delivery transaction, and
 * what the driver reports is reconciled with what was due (audit LED-F5, LED-F6).
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import {
  consumerWallets,
  deliveryAgents,
  deliveryAttempts,
  driverCashLedger,
  moneyJobs,
  orderTransitions,
  orders,
  payments,
  variants,
} from '@/db/schema/index.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { computeDriverCashTotals } from '@/shared/driver-cash/balance.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { MoneyJobKind } from '@/shared/jobs/kinds.js';
import { transitionOrder } from '@/shared/orders/transition.js';
import {
  auth,
  body,
  createMoneyWorld,
  drainJobs,
  expectSingleWinner,
  orderRow,
  placeOrder,
  raceAll,
  retailerPost,
  uniquePhone,
  type MoneyWorld,
} from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
let world: MoneyWorld;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
  world = await createMoneyWorld(app);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

/** A COD order sitting `out_for_delivery`, optionally with an in-house driver holding the cash. */
async function codOutForDelivery(w: MoneyWorld, opts: { driver: boolean; applyWallet?: boolean } = { driver: true }) {
  const { orderId } = await placeOrder(w, {
    paymentMethod: 'cod',
    ...(opts.applyWallet ? { applyWallet: true } : {}),
  });
  await retailerPost(w, orderId, 'accept');
  await retailerPost(w, orderId, 'pack');
  await retailerPost(w, orderId, 'handover', { agentName: 'Kit Agent', agentPhone: '+911111111112' });
  await retailerPost(w, orderId, 'depart');
  let driverId: string | null = null;
  let driverToken: string | null = null;
  if (opts.driver) {
    driverId = newId(IdPrefix.Driver);
    await db.insert(deliveryAgents).values({ id: driverId, phone: uniquePhone(), name: 'Kit Driver' });
    await db.update(orders).set({ assignedAgentId: driverId }).where(eq(orders.id, orderId));
    driverToken = signAccessToken({ sub: driverId, kind: 'driver' });
  }
  const order = await orderRow(orderId);
  const pay = await db.query.payments.findFirst({ where: eq(payments.orderId, orderId) });
  return { orderId, driverId, driverToken, otp: order.deliveryOtp!, due: pay!.amountPaise };
}

const driverDeliver = (token: string, orderId: string, payload: object) =>
  app.inject({
    method: 'POST',
    url: `/api/v1/driver/deliveries/${orderId}/deliver`,
    headers: auth(token),
    payload,
  });

const ledgerOf = (orderId: string) =>
  db.select().from(driverCashLedger).where(eq(driverCashLedger.orderId, orderId));

const paymentOf = (orderId: string) => db.query.payments.findFirst({ where: eq(payments.orderId, orderId) });

describe('COD settles inside the delivery transaction', () => {
  it('a driver delivery with no amount collects exactly what was due', async () => {
    const o = await codOutForDelivery(world);
    const res = await driverDeliver(o.driverToken!, o.orderId, { otp: o.otp });
    expect(res.statusCode, res.body).toBe(200);

    const pay = await paymentOf(o.orderId);
    expect(pay).toMatchObject({ status: 'succeeded', amountPaise: o.due });
    expect(pay!.gatewayRef).toMatch(/^COD-/);
    expect((await orderRow(o.orderId)).codCollectedPaise).toBe(o.due);
    expect((await ledgerOf(o.orderId)).map((l) => [l.entryKind, l.amountPaise])).toEqual([['collected', o.due]]);

    // The audit row records what was due and what was taken.
    const t = (await db.select().from(orderTransitions).where(eq(orderTransitions.orderId, o.orderId))).find(
      (x) => x.toStatus === 'delivered',
    );
    expect((t!.metadata as { cod: object }).cod).toEqual({ duePaise: o.due, collectedPaise: o.due, shortfallPaise: 0 });
  });

  it('a store-delivered COD order settles for the full amount with no driver ledger entry', async () => {
    const o = await codOutForDelivery(world, { driver: false });
    const res = await retailerPost(world, o.orderId, 'mark-delivered', { otp: o.otp });
    expect(res.statusCode, res.body).toBe(200);
    expect(await paymentOf(o.orderId)).toMatchObject({ status: 'succeeded', amountPaise: o.due });
    expect((await orderRow(o.orderId)).codCollectedPaise).toBe(o.due);
    expect(await ledgerOf(o.orderId)).toHaveLength(0);
  });

  it('wallet + COD: the cash due is the remainder, and that is what is collected', async () => {
    const w = await createMoneyWorld(app);
    await db
      .insert(consumerWallets)
      .values({ id: newId(IdPrefix.WalletTx).replace(/^wtx_/, 'wlt_'), consumerId: w.consumerId, balancePaise: 1_000, version: 0 });
    const o = await codOutForDelivery(w, { driver: true, applyWallet: true });
    const order = await orderRow(o.orderId);
    expect(order.walletAppliedPaise).toBe(1_000);
    expect(o.due).toBe(order.grandTotalPaise - 1_000);

    const res = await driverDeliver(o.driverToken!, o.orderId, { otp: o.otp });
    expect(res.statusCode, res.body).toBe(200);
    expect((await ledgerOf(o.orderId)).map((l) => [l.entryKind, l.amountPaise])).toEqual([['collected', o.due]]);
  });

  it('the driver app is told the exact due amount (wallet + COD), and delivering with it works', async () => {
    const w = await createMoneyWorld(app);
    await db
      .insert(consumerWallets)
      .values({ id: newId(IdPrefix.WalletTx).replace(/^wtx_/, 'wlt_'), consumerId: w.consumerId, balancePaise: 1_000, version: 0 });
    const o = await codOutForDelivery(w, { driver: true, applyWallet: true });
    const list = await app.inject({ method: 'GET', url: '/api/v1/driver/deliveries', headers: auth(o.driverToken!) });
    expect(list.statusCode, list.body).toBe(200);
    const row = (body(list).data as Array<{ id: string; codDuePaise: number; grandTotalPaise: number }>).find(
      (d) => d.id === o.orderId,
    );
    expect(row!.codDuePaise).toBe(o.due);
    expect(row!.codDuePaise).toBeLessThan(row!.grandTotalPaise); // the grand total would be refused
    const one = await app.inject({
      method: 'GET',
      url: `/api/v1/driver/deliveries/${o.orderId}`,
      headers: auth(o.driverToken!),
    });
    expect((body(one).data as { codDuePaise: number }).codDuePaise).toBe(o.due);

    expect((await driverDeliver(o.driverToken!, o.orderId, { otp: o.otp, codCollectedPaise: row!.grandTotalPaise })).statusCode).toBe(422);
    const ok = await driverDeliver(o.driverToken!, o.orderId, { otp: o.otp, codCollectedPaise: row!.codDuePaise });
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it('a rolled-back delivery settles nothing: payment stays pending, no ledger, status unchanged', async () => {
    const o = await codOutForDelivery(world);
    await expect(
      db.transaction(async (tx) => {
        await transitionOrder(tx, {
          orderId: o.orderId,
          toStatus: 'delivered',
          actorType: 'delivery_agent',
          actorId: o.driverId!,
        });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect((await paymentOf(o.orderId))!.status).toBe('pending');
    expect(await ledgerOf(o.orderId)).toHaveLength(0);
    expect((await orderRow(o.orderId)).status).toBe('out_for_delivery');
  });
});

describe('LED-F5: collected cash is reconciled with what was due', () => {
  it('rejects 0 collected: an unpaid COD order is undelivered, not delivered', async () => {
    const o = await codOutForDelivery(world);
    const res = await driverDeliver(o.driverToken!, o.orderId, { otp: o.otp, codCollectedPaise: 0 });
    expect(res.statusCode).toBe(422);
    expect(body(res).error.code).toBe('cod_collection_invalid');
    expect((await orderRow(o.orderId)).status).toBe('out_for_delivery');
    expect((await paymentOf(o.orderId))!.status).toBe('pending');
    expect(await ledgerOf(o.orderId)).toHaveLength(0);
  });

  it('rejects more than was due', async () => {
    const o = await codOutForDelivery(world);
    const res = await driverDeliver(o.driverToken!, o.orderId, { otp: o.otp, codCollectedPaise: o.due + 1 });
    expect(res.statusCode).toBe(422);
    expect(body(res).error.code).toBe('cod_collection_invalid');
    expect((await orderRow(o.orderId)).status).toBe('out_for_delivery');
  });

  it('a short collection with no reason is rejected and changes nothing — not even stock', async () => {
    const o = await codOutForDelivery(world);
    const before = await db.query.variants.findFirst({ where: eq(variants.id, world.variantId) });
    const res = await driverDeliver(o.driverToken!, o.orderId, { otp: o.otp, codCollectedPaise: o.due - 100 });
    expect(res.statusCode).toBe(422);
    expect(body(res).error.code).toBe('cod_shortfall_reason_required');
    expect((await orderRow(o.orderId)).status).toBe('out_for_delivery');
    expect((await paymentOf(o.orderId))!.status).toBe('pending');
    const after = await db.query.variants.findFirst({ where: eq(variants.id, world.variantId) });
    expect(after!.stock).toBe(before!.stock);
    expect(await db.select().from(deliveryAttempts).where(eq(deliveryAttempts.orderId, o.orderId))).toHaveLength(0);
  });

  it('a short collection with a reason delivers; payment = cash taken; ledger flags the gap; admins are paged', async () => {
    const o = await codOutForDelivery(world);
    const short = 150;
    const res = await driverDeliver(o.driverToken!, o.orderId, {
      otp: o.otp,
      codCollectedPaise: o.due - short,
      codShortfallReason: 'customer only had this much cash',
    });
    expect(res.statusCode, res.body).toBe(200);

    // The payment records what was really taken, so a later refund can never return more.
    expect(await paymentOf(o.orderId)).toMatchObject({ status: 'succeeded', amountPaise: o.due - short });
    expect((await orderRow(o.orderId)).codCollectedPaise).toBe(o.due - short);

    const ledger = await ledgerOf(o.orderId);
    expect(ledger.map((l) => [l.entryKind, l.amountPaise]).sort()).toEqual(
      [['collected', o.due - short], ['shortfall', short]].sort(),
    );
    expect(ledger.find((l) => l.entryKind === 'shortfall')!.note).toBe('customer only had this much cash');

    // The shortfall is a flag, not a debt the driver is carrying: only real cash counts.
    expect((await computeDriverCashTotals(db, o.driverId!)).outstandingPaise).toBe(o.due - short);

    const job = (await db.select().from(moneyJobs).where(eq(moneyJobs.subjectId, o.orderId))).find(
      (j) => j.kind === MoneyJobKind.OrderCodShortfall,
    );
    expect(job).toBeTruthy();
    await drainJobs();
    expect(
      (await db.select().from(moneyJobs).where(and(eq(moneyJobs.subjectId, o.orderId), eq(moneyJobs.kind, MoneyJobKind.OrderCodShortfall))))[0]!
        .status,
    ).toBe('succeeded');
  });

  it('store-collected cash must equal the amount due: a short figure would overpay the store payout', async () => {
    const o = await codOutForDelivery(world, { driver: false });
    await expect(
      transitionOrder(db, {
        orderId: o.orderId,
        toStatus: 'delivered',
        actorType: 'retailer',
        actorId: world.retailerId,
        delivery: { collectedPaise: o.due - 100, shortfallReason: 'customer short of cash' },
      }),
    ).rejects.toMatchObject({ httpStatus: 422, code: 'cod_collection_invalid' });
    expect((await orderRow(o.orderId)).status).toBe('out_for_delivery');
  });

  it('a prepaid order refuses a reported cash amount', async () => {
    const { orderId } = await placeOrder(world, { paymentMethod: 'upi' });
    await retailerPost(world, orderId, 'accept');
    await retailerPost(world, orderId, 'pack');
    await retailerPost(world, orderId, 'handover', { agentName: 'Kit Agent', agentPhone: '+911111111112' });
    await retailerPost(world, orderId, 'depart');
    await expect(
      transitionOrder(db, {
        orderId,
        toStatus: 'delivered',
        actorType: 'admin',
        actorId: world.adminId,
        delivery: { collectedPaise: 500 },
      }),
    ).rejects.toMatchObject({ httpStatus: 422, code: 'cod_collection_invalid' });
    expect((await orderRow(orderId)).status).toBe('out_for_delivery');
  });
});

describe('delivery replay and concurrency (PAY-F6 / LED-F6)', () => {
  it('six concurrent driver deliveries: one wins, stock drops once, one ledger row, one attempt', async () => {
    const o = await codOutForDelivery(world);
    const before = await db.query.variants.findFirst({ where: eq(variants.id, world.variantId) });

    const { fulfilled } = await raceAll(6, () => driverDeliver(o.driverToken!, o.orderId, { otp: o.otp }));
    expectSingleWinner(fulfilled);

    const after = await db.query.variants.findFirst({ where: eq(variants.id, world.variantId) });
    expect(after!.stock).toBe(before!.stock - 1);
    expect(await ledgerOf(o.orderId)).toHaveLength(1);
    expect(await db.select().from(deliveryAttempts).where(eq(deliveryAttempts.orderId, o.orderId))).toHaveLength(1);
    expect(await db.select().from(moneyJobs).where(eq(moneyJobs.subjectId, o.orderId))).toHaveLength(2);
  });

  it('a sequential replay is refused and changes nothing', async () => {
    const o = await codOutForDelivery(world);
    expect((await driverDeliver(o.driverToken!, o.orderId, { otp: o.otp })).statusCode).toBe(200);
    const stockAfterFirst = (await db.query.variants.findFirst({ where: eq(variants.id, world.variantId) }))!.stock;
    expect((await driverDeliver(o.driverToken!, o.orderId, { otp: o.otp })).statusCode).toBe(409);
    expect((await db.query.variants.findFirst({ where: eq(variants.id, world.variantId) }))!.stock).toBe(stockAfterFirst);
    expect(await ledgerOf(o.orderId)).toHaveLength(1);
  });
});
