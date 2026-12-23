import { describe, expect, it } from 'vitest';
import { pool } from '../../src/db/client.js';
import { withLeaderLock } from '../../src/shared/jobs/leader-lock.js';

const gate = () => {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  return { promise, release };
};

describe('withLeaderLock', () => {
  it('runs the function and returns its value', async () => {
    const res = await withLeaderLock('t:basic', async () => 42);
    expect(res).toEqual({ ran: true, value: 42 });
  });

  it('lets exactly one of two overlapping callers run; the other is skipped, not queued', async () => {
    const hold = gate();
    let runs = 0;
    const first = withLeaderLock('t:overlap', async () => {
      runs += 1;
      await hold.promise;
      return 'first';
    });
    // Give the first caller time to take the lock before the second tries.
    await new Promise((r) => setTimeout(r, 50));
    const second = await withLeaderLock('t:overlap', async () => {
      runs += 1;
      return 'second';
    });
    expect(second).toEqual({ ran: false });
    hold.release();
    expect(await first).toEqual({ ran: true, value: 'first' });
    expect(runs).toBe(1);
  });

  it('frees the lock when the function finishes, so the next tick can run', async () => {
    await withLeaderLock('t:reuse', async () => 1);
    expect(await withLeaderLock('t:reuse', async () => 2)).toEqual({ ran: true, value: 2 });
  });

  it('frees the lock when the function throws, and rethrows the error', async () => {
    await expect(
      withLeaderLock('t:throws', async () => {
        throw new Error('job exploded');
      }),
    ).rejects.toThrow('job exploded');
    expect(await withLeaderLock('t:throws', async () => 'ok')).toEqual({ ran: true, value: 'ok' });
  });

  it('does not block jobs with a different key', async () => {
    const hold = gate();
    const a = withLeaderLock('t:key-a', async () => hold.promise);
    await new Promise((r) => setTimeout(r, 50));
    expect(await withLeaderLock('t:key-b', async () => 'b')).toEqual({ ran: true, value: 'b' });
    hold.release();
    await a;
  });

  it('holds the lock for the whole run even when the pool hands out other connections meanwhile', async () => {
    const hold = gate();
    const first = withLeaderLock('t:session', async () => {
      // Burn several other pool connections while the lock is held.
      await Promise.all(Array.from({ length: 6 }, () => pool.query('SELECT pg_sleep(0.02)')));
      await hold.promise;
    });
    await new Promise((r) => setTimeout(r, 120));
    expect(await withLeaderLock('t:session', async () => 'x')).toEqual({ ran: false });
    hold.release();
    await first;
  });

  it('returns its connection to the pool (no leak across many runs)', async () => {
    for (let i = 0; i < 40; i += 1) await withLeaderLock('t:leak', async () => i);
    expect(pool.waitingCount).toBe(0);
  });
});
