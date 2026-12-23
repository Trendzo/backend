import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { pool } from '../../src/db/client.js';
import { createMoneyWorld, orderRow, placeOrder, retailerPost } from '../helpers/money-kit.js';
import {
  assertCollectOtp,
  assertDeliveryOtp,
  otpMatches,
} from '../../src/shared/orders/delivery-otp.js';
import { AppError } from '../../src/shared/errors/app-error.js';

describe('otpMatches', () => {
  it('accepts only the exact stored code', () => {
    expect(otpMatches('482913', '482913')).toBe(true);
    expect(otpMatches('482913', '482914')).toBe(false);
    expect(otpMatches('482913', '48291')).toBe(false);
    expect(otpMatches('482913', '4829130')).toBe(false);
    expect(otpMatches('482913', '')).toBe(false);
  });

  it('never accepts anything when there is no stored code', () => {
    expect(otpMatches(null, 'anything')).toBe(false);
    expect(otpMatches(null, '')).toBe(false);
    expect(otpMatches(undefined, undefined)).toBe(false);
    expect(otpMatches('', '')).toBe(false);
  });

  it('has no QA code', () => {
    expect(otpMatches('482913', '1111')).toBe(false);
    expect(otpMatches('1111', '1111')).toBe(true); // a stored code is a stored code; only it counts
  });

  it('does not accept a missing submission', () => {
    expect(otpMatches('482913', undefined)).toBe(false);
  });
});

describe('assert helpers', () => {
  const rejects = (fn: () => void, message: string) => {
    try {
      fn();
    } catch (e) {
      expect(e).toBeInstanceOf(AppError);
      expect((e as AppError).httpStatus).toBe(403);
      expect((e as AppError).message).toBe(message);
      return;
    }
    throw new Error('expected a 403');
  };

  it('assertDeliveryOtp: throws 403 on a wrong, missing or unset code', () => {
    expect(() => assertDeliveryOtp({ deliveryOtp: '123456' }, '123456')).not.toThrow();
    rejects(() => assertDeliveryOtp({ deliveryOtp: '123456' }, '000000'), 'Delivery OTP missing or incorrect');
    rejects(() => assertDeliveryOtp({ deliveryOtp: '123456' }, undefined), 'Delivery OTP missing or incorrect');
    rejects(() => assertDeliveryOtp({ deliveryOtp: null }, '123456'), 'Delivery OTP missing or incorrect');
  });

  it('assertCollectOtp: throws 403 on a wrong, missing or unset code', () => {
    expect(() => assertCollectOtp({ collectOtp: '654321' }, '654321')).not.toThrow();
    rejects(() => assertCollectOtp({ collectOtp: '654321' }, '1111'), 'Collection OTP missing or incorrect');
    rejects(() => assertCollectOtp({ collectOtp: null }, 'x'), 'Collection OTP missing or incorrect');
  });
});

describe('migration 0092 backfill', () => {
  const sql = readFileSync(resolve(process.cwd(), 'src/db/migrations/0092_backfill_delivery_otps.sql'), 'utf8');
  let app: ReturnType<typeof buildApp>;
  beforeAll(async () => {
    app = buildApp();
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  it('gives open door-delivery orders a real 6-digit OTP and touches nothing else', async () => {
    const world = await createMoneyWorld(app);
    const open = (await placeOrder(world, {})).orderId;
    const outForDelivery = (await placeOrder(world, {})).orderId;
    const keeps = (await placeOrder(world, {})).orderId;
    const pickup = (await placeOrder(world, {})).orderId;
    const finished = (await placeOrder(world, {})).orderId;
    const cancelled = (await placeOrder(world, {})).orderId;

    await pool.query('UPDATE orders SET delivery_otp = NULL WHERE id = ANY($1)', [[open, outForDelivery, finished, cancelled]]);
    await pool.query("UPDATE orders SET status = 'out_for_delivery' WHERE id = $1", [outForDelivery]);
    await pool.query("UPDATE orders SET status = 'closed' WHERE id = $1", [finished]);
    await pool.query("UPDATE orders SET status = 'cancelled' WHERE id = $1", [cancelled]);
    await pool.query("UPDATE orders SET delivery_otp = '424242' WHERE id = $1", [keeps]);
    // Pickup orders never carry an OTP (CHECK orders_delivery_otp_method_guard).
    await pool.query("UPDATE orders SET delivery_method = 'pickup', delivery_otp = NULL WHERE id = $1", [pickup]);

    await pool.query(sql);

    const otp = async (id: string) => (await orderRow(id)).deliveryOtp;
    expect(await otp(open)).toMatch(/^\d{6}$/);
    expect(await otp(outForDelivery)).toMatch(/^\d{6}$/);
    expect(await otp(keeps)).toBe('424242'); // an existing code is never replaced
    expect(await otp(pickup)).toBeNull(); // pickup orders carry none (CHECK constraint)
    expect(await otp(finished)).toBeNull(); // finished orders are left alone
    expect(await otp(cancelled)).toBeNull();

    // Idempotent: a second run changes nothing.
    const snapshot = [await otp(open), await otp(outForDelivery)];
    await pool.query(sql);
    expect([await otp(open), await otp(outForDelivery)]).toEqual(snapshot);
  });

  it('a backfilled order can actually be delivered with its new code, and not with 1111', async () => {
    const world = await createMoneyWorld(app);
    const { orderId } = await placeOrder(world, {});
    await retailerPost(world, orderId, 'accept');
    await retailerPost(world, orderId, 'pack');
    await retailerPost(world, orderId, 'handover', { agentName: 'Kit Agent', agentPhone: '+911111111112' });
    await retailerPost(world, orderId, 'depart');
    await pool.query('UPDATE orders SET delivery_otp = NULL WHERE id = $1', [orderId]);
    await pool.query(sql);
    const code = (await orderRow(orderId)).deliveryOtp!;
    expect(code).toMatch(/^\d{6}$/);
    expect((await retailerPost(world, orderId, 'mark-delivered', { otp: '1111' })).statusCode).toBe(403);
    expect((await retailerPost(world, orderId, 'mark-delivered', { otp: code })).statusCode).toBe(200);
  });
});
