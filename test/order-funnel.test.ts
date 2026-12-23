/**
 * Phase 3 — the order-lifecycle money funnel (audit PAY-F6, PAY-F13, LED-F5, LED-F6, LED-F12, INV-H7).
 *
 * `transitionOrder` is the one door every status change walks through. These tests pin what that
 * door guarantees: one transaction, one winner under concurrency, and post-delivery work that is
 * queued atomically and can never block or undo a delivery.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import {
  invoices,
  moneyJobs,
  orderGroups,
  orderItems,
  orderTransitions,
  orders,
  payments,
  refunds,
  returns,
} from '@/db/schema/index.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { MoneyJobKind } from '@/shared/jobs/kinds.js';
import { sweepAutoCloseDelivered } from '@/shared/orders/lifecycle-sweeps.js';
import { transitionOrder } from '@/shared/orders/transition.js';
import {
  captureGatewayPayment,
  createMoneyWorld,
  drainJobs,
  driveToDelivered,
  expectSingleWinner,
  orderRow,
  placeOrder,
  raceAll,
  retailerPost,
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

const transitionsTo = async (orderId: string, status: string) =>
  (await db.select().from(orderTransitions).where(eq(orderTransitions.orderId, orderId))).filter(
    (t) => t.toStatus === status,
  );

const jobsFor = (orderId: string) =>
  db.select().from(moneyJobs).where(eq(moneyJobs.subjectId, orderId));

describe('PAY-F6: a status move is a compare-and-swap, not read-then-write', () => {
  it('eight concurrent accepts: exactly one wins, one transition row, the rest get a clean 409', async () => {
    const { orderId } = await placeOrder(world, {});
    const { fulfilled } = await raceAll(8, () => retailerPost(world, orderId, 'accept'));
    expectSingleWinner(fulfilled);
    expect(fulfilled.filter((r) => r.statusCode === 409)).toHaveLength(7);
    expect(await transitionsTo(orderId, 'accepted')).toHaveLength(1);
    expect((await orderRow(orderId)).status).toBe('accepted');
  });

  it('a concurrent accept and cancel serialise: the audit trail is one unbroken chain of real statuses', async () => {
    const { orderId } = await placeOrder(world, {});
    const { cancelOrder } = await import('@/shared/orders/cancel.js');
    const results = await Promise.allSettled([
      retailerPost(world, orderId, 'accept'),
      cancelOrder(db, { orderId, actorType: 'admin', actorId: world.adminId, reason: 'race' }),
    ]);
    // Either order of arrival is legal (cancel-then-accept is refused; accept-then-cancel is a
    // valid pair). What must never happen is two moves FROM the same status.
    const chain = (await db.select().from(orderTransitions).where(eq(orderTransitions.orderId, orderId))).sort(
      (x, y) => x.at.getTime() - y.at.getTime(),
    );
    const moves = chain.filter((t) => t.toStatus === 'accepted' || t.toStatus === 'cancelled');
    for (let i = 1; i < moves.length; i += 1) expect(moves[i]!.fromStatus).toBe(moves[i - 1]!.toStatus);
    expect(new Set(moves.map((m) => m.fromStatus)).size).toBe(moves.length);
    expect((await orderRow(orderId)).status).toBe(moves[moves.length - 1]!.toStatus);
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
  });
});

describe('PAY-F6: a gateway capture racing the abandonment sweep', () => {
  it('never deadlocks and never leaves a captured payment on a cancelled order without a refund', async () => {
    const { cancelOrder } = await import('@/shared/orders/cancel.js');
    for (let i = 0; i < 6; i += 1) {
      const { orderId } = await placeOrder(world, { awaitingPayment: true });
      const results = await Promise.allSettled([
        captureGatewayPayment(orderId),
        cancelOrder(db, { orderId, actorType: 'system', actorId: 'system', reason: 'payment_abandoned' }),
      ]);
      // The capture path must never throw (a deadlock victim would surface here); the cancel may
      // legitimately lose with a 409 if the capture confirmed the order first.
      expect(results[0]!.status, String((results[0] as PromiseRejectedResult).reason)).toBe('fulfilled');
      if (results[1]!.status === 'rejected') {
        expect((results[1] as PromiseRejectedResult).reason).toMatchObject({ httpStatus: 409 });
      }

      const order = await orderRow(orderId);
      const pay = (await db.select().from(payments).where(eq(payments.orderId, orderId)))[0]!;
      if (order.status === 'cancelled' && pay.status === 'succeeded') {
        // The money was taken before the cancel: the cancel must have refunded it.
        expect(await db.select().from(refunds).where(eq(refunds.orderId, orderId))).toHaveLength(1);
      }
      if (order.status !== 'cancelled') expect(pay.status).toBe('succeeded');
    }
  });
});

describe('3.1: the funnel is atomic and composable', () => {
  it('joins the caller transaction: a rollback after the move leaves status, audit row and jobs untouched', async () => {
    const { orderId } = await placeOrder(world, {});
    await expect(
      db.transaction(async (tx) => {
        await transitionOrder(tx, {
          orderId,
          toStatus: 'accepted',
          actorType: 'retailer',
          actorId: world.retailerId,
        });
        throw new Error('the surrounding operation failed');
      }),
    ).rejects.toThrow('the surrounding operation failed');
    expect((await orderRow(orderId)).status).toBe('routing');
    expect(await transitionsTo(orderId, 'accepted')).toHaveLength(0);
  });

  it('an illegal move changes nothing', async () => {
    const { orderId } = await placeOrder(world, {});
    await expect(
      transitionOrder(db, {
        orderId,
        toStatus: 'delivered',
        actorType: 'admin',
        actorId: world.adminId,
      }),
    ).rejects.toMatchObject({ httpStatus: 409 });
    expect((await orderRow(orderId)).status).toBe('routing');
    expect(await transitionsTo(orderId, 'delivered')).toHaveLength(0);
  });

  it('unknown order is a 404, not a crash', async () => {
    await expect(
      transitionOrder(db, {
        orderId: 'ord_does_not_exist',
        toStatus: 'accepted',
        actorType: 'retailer',
        actorId: 'x',
      }),
    ).rejects.toMatchObject({ httpStatus: 404 });
  });
});

describe('3.3: post-delivery work is queued atomically and run by the outbox', () => {
  it('delivery queues loyalty + tax invoice; nothing is issued until the worker runs (the commission is invoiced per payout, not per order)', async () => {
    const { orderId } = await placeOrder(world, {});
    await driveToDelivered(world, orderId, { drain: false });

    const queued = await jobsFor(orderId);
    expect(queued.map((j) => j.kind).sort()).toEqual(
      [MoneyJobKind.OrderLoyaltyGrant, MoneyJobKind.OrderTaxInvoice].sort(),
    );
    expect(queued.every((j) => j.status === 'pending')).toBe(true);
    expect(await db.select().from(invoices).where(eq(invoices.orderId, orderId))).toHaveLength(0);

    await drainJobs();
    expect((await jobsFor(orderId)).every((j) => j.status === 'succeeded')).toBe(true);
    const issued = await db.select().from(invoices).where(eq(invoices.orderId, orderId));
    expect(issued.map((i) => i.kind)).toEqual(['tax_invoice']);
  });

  it('is idempotent: draining again, or re-queuing the same work, issues nothing new', async () => {
    const { orderId } = await placeOrder(world, {});
    await driveToDelivered(world, orderId);
    const before = await db.select().from(invoices).where(eq(invoices.orderId, orderId));

    expect((await drainJobs()).claimed).toBe(0);
    const { enqueueJob } = await import('@/shared/jobs/outbox.js');
    const again = await enqueueJob(db, { kind: MoneyJobKind.OrderTaxInvoice, subjectId: orderId });
    expect(again.created).toBe(false); // UNIQUE(kind, subject): one job per order per kind

    expect(await db.select().from(invoices).where(eq(invoices.orderId, orderId))).toHaveLength(before.length);
  });

  it('a delivery that rolls back leaves no jobs behind', async () => {
    const { orderId } = await placeOrder(world, {});
    await retailerPost(world, orderId, 'accept');
    await retailerPost(world, orderId, 'pack');
    await retailerPost(world, orderId, 'handover', { agentName: 'Kit Agent', agentPhone: '+911111111112' });
    await retailerPost(world, orderId, 'depart');
    await expect(
      db.transaction(async (tx) => {
        await transitionOrder(tx, { orderId, toStatus: 'delivered', actorType: 'admin', actorId: world.adminId });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await jobsFor(orderId)).toHaveLength(0);
    expect((await orderRow(orderId)).status).toBe('out_for_delivery');
  });

  it('a replayed delivery issues one set of jobs and one loyalty credit', async () => {
    const { orderId } = await placeOrder(world, {});
    await driveToDelivered(world, orderId, { drain: false });
    const otp = (await orderRow(orderId)).deliveryOtp;
    const replay = await retailerPost(world, orderId, 'mark-delivered', { otp });
    expect(replay.statusCode).toBe(409);
    expect(await jobsFor(orderId)).toHaveLength(2);
  });
});

describe('delivered → closed racing a return being opened', () => {
  it('the sweep waits for the order lock, sees the return and leaves the order open', async () => {
    const { orderId } = await placeOrder(world, {});
    await driveToDelivered(world, orderId);
    // Past the close cutoff, as the sweep would see it in production.
    const at = new Date(Date.now() - 10 * 86_400_000);
    await db.update(orders).set({ deliveredAt: at }).where(eq(orders.id, orderId));
    const [item] = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId));

    // A return being opened holds the order lock and has not committed when the sweep looks.
    const opening = db.transaction(async (tx) => {
      await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, orderId)).for('update');
      await tx.insert(returns).values({
        id: newId(IdPrefix.Return),
        orderItemId: item!.id,
        kind: 'standard_return',
        photos: [],
        consumerPhotos: [],
        storeDecision: 'pending',
      });
      await new Promise((r) => setTimeout(r, 400));
    });
    await new Promise((r) => setTimeout(r, 100));
    const closed = await sweepAutoCloseDelivered(db);
    await opening;

    expect(closed).toBe(0);
    expect((await orderRow(orderId)).status).toBe('delivered');
  });
});

describe('group roll-up under concurrency', () => {
  it('two sibling orders delivered at the same moment leave the group all_delivered', async () => {
    const a = await placeOrder(world, {});
    const b = await placeOrder(world, {});
    // Make b a sibling of a (a multi-store cart yields one group with several children).
    const aRow = await orderRow(a.orderId);
    await db.update(orders).set({ groupId: aRow.groupId }).where(eq(orders.id, b.orderId));

    for (const id of [a.orderId, b.orderId]) {
      await retailerPost(world, id, 'accept');
      await retailerPost(world, id, 'pack');
      await retailerPost(world, id, 'handover', { agentName: 'Kit Agent', agentPhone: '+911111111112' });
      await retailerPost(world, id, 'depart');
    }
    const otps = await Promise.all([a.orderId, b.orderId].map(async (id) => (await orderRow(id)).deliveryOtp));
    const { fulfilled } = await raceAll(2, (i) =>
      retailerPost(world, i === 0 ? a.orderId : b.orderId, 'mark-delivered', { otp: otps[i] }),
    );
    expect(fulfilled.map((r) => r.statusCode)).toEqual([200, 200]);

    const group = await db.query.orderGroups.findFirst({ where: eq(orderGroups.id, aRow.groupId) });
    expect(group?.status).toBe('all_delivered');
  });
});

// Keeps the import used when the suite is trimmed.
void and;
