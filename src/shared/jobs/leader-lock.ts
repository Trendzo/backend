/**
 * Leader lock for background jobs.
 *
 * Every instance runs the same `setInterval`s. With two instances (a rolling deploy, a
 * second replica, a standby that was never switched off) each sweep ran twice a minute:
 * double-cancelling orders, double-sending refunds. `withLeaderLock(key, fn)` runs `fn`
 * only on the instance that wins a Postgres advisory lock; every other instance skips that
 * tick (it does not queue), and the next tick tries again.
 *
 * The lock is SESSION-scoped (`pg_try_advisory_lock`), so it must be taken and released on
 * the same connection. A pool hands out a different connection per query, so this checks
 * one out for the whole run — otherwise `unlock` would land on another session and the
 * lock would stay held until that connection died. If the unlock cannot be confirmed the
 * connection is destroyed instead of returned, which releases the lock server-side.
 */
import { pool } from '@/db/client.js';

export type LeaderResult<T> = { ran: true; value: T } | { ran: false };

const lockKey = (key: string) => `closetx:job:${key}`;

export async function withLeaderLock<T>(
  key: string,
  fn: () => Promise<T>,
): Promise<LeaderResult<T>> {
  const client = await pool.connect();
  let destroy = false;
  try {
    let acquired: boolean;
    try {
      const { rows } = await client.query<{ ok: boolean }>(
        'SELECT pg_try_advisory_lock(hashtext($1)) AS ok',
        [lockKey(key)],
      );
      acquired = rows[0]?.ok === true;
    } catch (err) {
      destroy = true; // the connection is suspect, and may or may not hold the lock
      throw err;
    }
    if (!acquired) return { ran: false };
    try {
      return { ran: true, value: await fn() };
    } finally {
      const released = await client
        .query<{ ok: boolean }>('SELECT pg_advisory_unlock(hashtext($1)) AS ok', [lockKey(key)])
        .then((r) => r.rows[0]?.ok === true)
        .catch(() => false);
      // Could not prove the lock is gone: kill the session so Postgres frees it.
      if (!released) destroy = true;
    }
  } finally {
    client.release(destroy);
  }
}
