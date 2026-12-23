/** Self-test for the money kit: the helpers every finance test leans on must themselves be right. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { pool } from '@/db/client.js';
import {
  closeOrder,
  createMoneyWorld,
  driveToDelivered,
  expectSingleWinner,
  freezeClock,
  orderRow,
  placeOrder,
  raceAll,
  retailerPost,
  unfreezeClock,
  uniquePhone,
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

describe('money kit', () => {
  it('uniquePhone never repeats', () => {
    const seen = new Set(Array.from({ length: 500 }, () => uniquePhone()));
    expect(seen.size).toBe(500);
  });

  it('walks an order placed → delivered → closed with the real OTP', async () => {
    const world = await createMoneyWorld(app);
    const { orderId, order } = await placeOrder(world, {});
    expect(order.status).toBe('routing');
    const delivered = await driveToDelivered(world, orderId);
    expect(delivered.status).toBe('delivered');
    expect(delivered.deliveryOtp).not.toBe('1111');
    expect((await closeOrder(orderId)).status).toBe('closed');
  });

  it('delivery OTP is never the QA value and a wrong one is refused', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    await retailerPost(world, orderId, 'accept');
    await retailerPost(world, orderId, 'pack');
    await retailerPost(world, orderId, 'handover', { agentName: 'A', agentPhone: '+911111111112' });
    await retailerPost(world, orderId, 'depart');
    const otp = (await orderRow(orderId)).deliveryOtp!;
    expect(otp).toMatch(/^\d{4,8}$/);
    const wrong = [...otp].map((d) => String((Number(d) + 1) % 10)).join('');
    expect(wrong).not.toBe('1111');
    const res = await retailerPost(world, orderId, 'mark-delivered', { otp: wrong });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect((await orderRow(orderId)).status).not.toBe('delivered');
  });

  it('raceAll collects every outcome without throwing; expectSingleWinner judges them', async () => {
    const out = await raceAll(3, async (i) => {
      if (i === 1) throw new Error('boom');
      return { statusCode: i === 0 ? 200 : 409, body: '{}' };
    });
    expect(out.fulfilled).toHaveLength(2);
    expect(out.rejected).toHaveLength(1);
    expectSingleWinner([
      { statusCode: 200, body: '{}' },
      { statusCode: 409, body: '{}' },
      { statusCode: 409, body: '{}' },
    ]);
    expect(() =>
      expectSingleWinner([
        { statusCode: 200, body: '{}' },
        { statusCode: 200, body: '{}' },
      ]),
    ).toThrow();
  });

  it('freezeClock pins new Date() and unfreezeClock releases it', () => {
    freezeClock('2027-03-31T19:00:00Z');
    expect(new Date().toISOString()).toBe('2027-03-31T19:00:00.000Z');
    unfreezeClock();
    expect(new Date().getFullYear()).toBeGreaterThanOrEqual(2026);
  });
});
