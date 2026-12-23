/**
 * One rate limiter for the endpoints where repetition costs money or can be used to guess: checkout,
 * payment verification and password login. A fixed window per (limiter name, caller).
 *
 * Counters live in this process. The deployment is a single app instance, so that is the whole
 * truth; if the app is ever scaled out the limit becomes per instance (a looser, not a broken,
 * bound) and this is the one place to move the counters into shared storage. Money correctness never
 * depends on it — idempotency keys, compare-and-swap and database constraints are what make a
 * repeated request harmless. This only stops a loop from hammering the gateway, the database or a
 * password.
 *
 * Only a caller's OWN requests count: a 429 is returned to the caller who exceeded the limit.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';

type Window = { count: number; resetAt: number };

const windows = new Map<string, Window>();
const SWEEP_AT = 10_000;

function sweep(now: number) {
  for (const [k, w] of windows) if (w.resetAt <= now) windows.delete(k);
}

export type RateLimitOptions = {
  /** Distinct per limiter, so one endpoint's budget never spends another's. */
  name: string;
  max: number;
  windowMs: number;
  /** `user` keys on the authenticated subject (falls back to the IP); `ip` on the client address. */
  by: 'user' | 'ip';
};

export function rateLimit(opts: RateLimitOptions) {
  return async function limit(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const now = Date.now();
    if (windows.size > SWEEP_AT) sweep(now);
    const who = opts.by === 'user' ? (req.auth?.sub ?? req.ip) : req.ip;
    const key = `${opts.name}:${who}`;
    let w = windows.get(key);
    if (!w || w.resetAt <= now) {
      w = { count: 0, resetAt: now + opts.windowMs };
      windows.set(key, w);
    }
    w.count += 1;
    if (w.count > opts.max) {
      void reply.header('retry-after', Math.max(1, Math.ceil((w.resetAt - now) / 1000)));
      throw new AppError(429, ErrorCode.RateLimited, 'Too many requests — please wait a moment and try again');
    }
  };
}

/** Test seam: forget every counter. */
export function resetRateLimits(): void {
  windows.clear();
}
