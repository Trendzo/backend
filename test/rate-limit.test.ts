import Fastify from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';
import { rateLimit, resetRateLimits } from '@/shared/http/rate-limit.js';
import { AppError } from '@/shared/errors/app-error.js';

beforeEach(resetRateLimits);

function appWith(limit: ReturnType<typeof rateLimit>) {
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) => {
    const status = err instanceof AppError ? err.httpStatus : 500;
    return reply.status(status).send({ code: (err as AppError).code });
  });
  app.post('/x', { preHandler: limit }, async () => ({ ok: true }));
  return app;
}

describe('rateLimit', () => {
  it('allows the budget, then answers 429 with Retry-After; another limiter is unaffected', async () => {
    const a = appWith(rateLimit({ name: 'a', max: 3, windowMs: 60_000, by: 'ip' }));
    const b = appWith(rateLimit({ name: 'b', max: 3, windowMs: 60_000, by: 'ip' }));
    for (let i = 0; i < 3; i += 1) expect((await a.inject({ method: 'POST', url: '/x' })).statusCode).toBe(200);
    const over = await a.inject({ method: 'POST', url: '/x' });
    expect(over.statusCode).toBe(429);
    expect(Number(over.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect((await b.inject({ method: 'POST', url: '/x' })).statusCode).toBe(200);
  });

  it('the window reopens after it elapses', async () => {
    const app = appWith(rateLimit({ name: 'w', max: 1, windowMs: 30, by: 'ip' }));
    expect((await app.inject({ method: 'POST', url: '/x' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/x' })).statusCode).toBe(429);
    await new Promise((r) => setTimeout(r, 50));
    expect((await app.inject({ method: 'POST', url: '/x' })).statusCode).toBe(200);
  });
});
