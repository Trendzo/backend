/**
 * CHARACTERIZATION TESTS: payments, refunds and the Razorpay webhook (audit PAY-F11). The acknowledgement
 * findings (PAY-F1, PAY-F8) moved to test/webhook-events.test.ts, the refund-leg findings (PAY-F2..F5)
 * to test/refund-legs.test.ts and the abandonment-sweep finding to test/stale-payment-sweep.test.ts.
 * Pin today's behaviour, defects included; rewrite deliberately when a phase fixes one.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '@/app.js';
import { pool } from '@/db/client.js';
import { signedWebhook } from '../helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('webhook signature (PAY-F11: no unsigned path in any environment)', () => {
  const body = { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_x', order_id: 'order_x' } } } };
  const post = (headers: Record<string, string>, payload: string) =>
    app.inject({ method: 'POST', url: '/api/v1/webhooks/razorpay', headers, payload });

  it('rejects a missing, malformed or wrongly keyed signature', async () => {
    const ok = signedWebhook(body);
    expect((await post({ 'content-type': 'application/json' }, ok.payload)).statusCode).toBe(400);
    expect((await post({ ...ok.headers, 'x-razorpay-signature': 'nope' }, ok.payload)).statusCode).toBe(400);
    const wrongKey = signedWebhook(body, 'some-other-secret');
    expect((await post(wrongKey.headers, wrongKey.payload)).statusCode).toBe(400);
  });

  it('rejects a body that was altered after signing', async () => {
    const ok = signedWebhook(body);
    expect((await post(ok.headers, ok.payload.replace('pay_x', 'pay_y'))).statusCode).toBe(400);
  });
});
