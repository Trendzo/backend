import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const alerts = vi.hoisted(() => ({ notifyAllAdmins: vi.fn(async () => undefined) }));
vi.mock('../../src/shared/notify-admins.js', () => alerts);

import { db, pool } from '../../src/db/client.js';
import { moneyJobs } from '../../src/db/schema/index.js';
import {
  backoffMs,
  enqueueJob,
  registerJobHandler,
  retryDeadJob,
  runDueJobs,
} from '../../src/shared/jobs/outbox.js';

const rowOf = async (kind: string, subjectId: string) =>
  (await db.select().from(moneyJobs).where(eq(moneyJobs.subjectId, subjectId))).find((r) => r.kind === kind)!;

const offs: Array<() => void> = [];
const handler = (kind: string, fn: (job: { subjectId: string; payload: unknown }) => Promise<void>) => {
  const off = registerJobHandler(kind, fn as never);
  offs.push(off);
  return fn;
};

beforeEach(async () => {
  await pool.query('DELETE FROM money_jobs');
  alerts.notifyAllAdmins.mockClear();
});
afterEach(() => {
  while (offs.length) offs.pop()!();
});

describe('enqueueJob', () => {
  it('queues a pending job', async () => {
    const res = await enqueueJob(db, { kind: 't.a', subjectId: 's1', payload: { x: 1 } });
    expect(res.created).toBe(true);
    expect(await rowOf('t.a', 's1')).toMatchObject({ status: 'pending', attempts: 0, payload: { x: 1 } });
  });

  it('is idempotent on (kind, subject): a replay or double click never queues the work twice', async () => {
    const [a, b] = await Promise.all([
      enqueueJob(db, { kind: 't.a', subjectId: 's1' }),
      enqueueJob(db, { kind: 't.a', subjectId: 's1' }),
    ]);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect(a.id).toBe(b.id);
    expect((await pool.query('SELECT 1 FROM money_jobs')).rowCount).toBe(1);
    // A different kind or subject is a different job.
    await enqueueJob(db, { kind: 't.b', subjectId: 's1' });
    await enqueueJob(db, { kind: 't.a', subjectId: 's2' });
    expect((await pool.query('SELECT 1 FROM money_jobs')).rowCount).toBe(3);
  });

  it('is atomic with the caller transaction: a rolled-back change leaves no job behind', async () => {
    await expect(
      db.transaction(async (tx) => {
        await enqueueJob(tx, { kind: 't.a', subjectId: 'rolled-back' });
        throw new Error('business step failed');
      }),
    ).rejects.toThrow('business step failed');
    expect((await pool.query('SELECT 1 FROM money_jobs')).rowCount).toBe(0);
  });
});

describe('runDueJobs', () => {
  it('runs a due job once and marks it succeeded', async () => {
    const fn = vi.fn(async (_job: { subjectId: string; payload: unknown }) => undefined);
    handler('t.ok', fn);
    await enqueueJob(db, { kind: 't.ok', subjectId: 's1', payload: { a: 1 } });
    const res = await runDueJobs();
    expect(res).toMatchObject({ claimed: 1, succeeded: 1 });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn.mock.calls[0]![0]).toMatchObject({ subjectId: 's1', payload: { a: 1 } });
    expect(await rowOf('t.ok', 's1')).toMatchObject({ status: 'succeeded', attempts: 1, lockedAt: null });
    // Already done: the next tick does nothing.
    expect((await runDueJobs()).claimed).toBe(0);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('does not run a job before its run time', async () => {
    const fn = vi.fn(async () => undefined);
    handler('t.later', fn);
    await enqueueJob(db, { kind: 't.later', subjectId: 's1', runAt: new Date(Date.now() + 3_600_000) });
    expect((await runDueJobs()).claimed).toBe(0);
    expect(fn).not.toHaveBeenCalled();
  });

  it('retries a failing job with backoff, then succeeds', async () => {
    let calls = 0;
    handler('t.flaky', async () => {
      calls += 1;
      if (calls === 1) throw new Error('gateway timeout');
    });
    await enqueueJob(db, { kind: 't.flaky', subjectId: 's1' });
    const t0 = new Date();
    expect(await runDueJobs({ now: t0 })).toMatchObject({ claimed: 1, retried: 1 });
    const afterFail = await rowOf('t.flaky', 's1');
    expect(afterFail).toMatchObject({ status: 'pending', attempts: 1, lastError: 'gateway timeout' });
    expect(afterFail.nextRunAt.getTime()).toBeGreaterThanOrEqual(t0.getTime() + backoffMs(1) - 5);

    // Not yet due.
    expect((await runDueJobs({ now: new Date(t0.getTime() + 1_000) })).claimed).toBe(0);
    // Once the backoff has elapsed it runs again and succeeds.
    const later = new Date(t0.getTime() + backoffMs(1) + 1_000);
    expect(await runDueJobs({ now: later })).toMatchObject({ claimed: 1, succeeded: 1 });
    expect(await rowOf('t.flaky', 's1')).toMatchObject({ status: 'succeeded', attempts: 2 });
  });

  it('dead-letters a poison job after max attempts and alerts admins, and never runs it again', async () => {
    const fn = vi.fn(async () => {
      throw new Error('always broken');
    });
    handler('t.poison', fn);
    await enqueueJob(db, { kind: 't.poison', subjectId: 's1', maxAttempts: 3 });
    let now = new Date();
    for (let i = 0; i < 3; i += 1) {
      await runDueJobs({ now });
      now = new Date(now.getTime() + 24 * 3_600_000);
    }
    expect(await rowOf('t.poison', 's1')).toMatchObject({
      status: 'dead',
      attempts: 3,
      lastError: 'always broken',
    });
    expect(alerts.notifyAllAdmins).toHaveBeenCalledTimes(1);
    expect(alerts.notifyAllAdmins).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining('failed permanently') }),
    );
    await runDueJobs({ now: new Date(now.getTime() + 24 * 3_600_000) });
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('treats a missing handler as a failure of that job, not a crash of the worker', async () => {
    const ok = vi.fn(async () => undefined);
    handler('t.known', ok);
    await enqueueJob(db, { kind: 't.unknown', subjectId: 's1' });
    await enqueueJob(db, { kind: 't.known', subjectId: 's1' });
    const res = await runDueJobs();
    expect(res).toMatchObject({ claimed: 2, succeeded: 1, retried: 1 });
    expect(ok).toHaveBeenCalledTimes(1);
    expect((await rowOf('t.unknown', 's1')).lastError).toContain('No handler');
  });

  it('fails a handler that never returns instead of hanging the worker', async () => {
    handler('t.hang', () => new Promise(() => undefined));
    await enqueueJob(db, { kind: 't.hang', subjectId: 's1' });
    const res = await runDueJobs({ jobTimeoutMs: 50 });
    expect(res).toMatchObject({ claimed: 1, retried: 1 });
    expect((await rowOf('t.hang', 's1')).lastError).toContain('timed out');
  });

  it('two workers at once never run the same job twice', async () => {
    const fn = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    handler('t.race', fn);
    for (let i = 0; i < 12; i += 1) await enqueueJob(db, { kind: 't.race', subjectId: `s${i}` });
    const [a, b, c] = await Promise.all([
      runDueJobs({ limit: 20 }),
      runDueJobs({ limit: 20 }),
      runDueJobs({ limit: 20 }),
    ]);
    expect(a.claimed + b.claimed + c.claimed).toBe(12);
    expect(fn).toHaveBeenCalledTimes(12);
    const done = await pool.query("SELECT 1 FROM money_jobs WHERE status = 'succeeded'");
    expect(done.rowCount).toBe(12);
  });

  it('reclaims a job whose worker died mid-run, counting the lost attempt', async () => {
    const fn = vi.fn(async () => undefined);
    handler('t.crash', fn);
    await enqueueJob(db, { kind: 't.crash', subjectId: 's1' });
    // Simulate a worker that claimed the job and then died 20 minutes ago.
    await pool.query(
      "UPDATE money_jobs SET status = 'running', attempts = 1, locked_at = now() - interval '20 minutes'",
    );
    const res = await runDueJobs();
    expect(res.reclaimed).toBe(1);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(await rowOf('t.crash', 's1')).toMatchObject({ status: 'succeeded', attempts: 2 });
  });

  it('dead-letters a reclaimed job that has used all its attempts (a job that kills its worker)', async () => {
    await enqueueJob(db, { kind: 't.killer', subjectId: 's1', maxAttempts: 2 });
    await pool.query(
      "UPDATE money_jobs SET status = 'running', attempts = 2, locked_at = now() - interval '20 minutes'",
    );
    await runDueJobs();
    expect(await rowOf('t.killer', 's1')).toMatchObject({ status: 'dead' });
    expect(alerts.notifyAllAdmins).toHaveBeenCalledTimes(1);
  });

  it('leaves a job that is legitimately still running alone', async () => {
    const fn = vi.fn(async () => undefined);
    handler('t.slow', fn);
    await enqueueJob(db, { kind: 't.slow', subjectId: 's1' });
    await pool.query("UPDATE money_jobs SET status = 'running', attempts = 1, locked_at = now()");
    const res = await runDueJobs();
    expect(res.reclaimed).toBe(0);
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('retryDeadJob', () => {
  it('puts a dead job back in the queue with a fresh attempt budget', async () => {
    let fail = true;
    handler('t.revive', async () => {
      if (fail) throw new Error('nope');
    });
    const { id } = await enqueueJob(db, { kind: 't.revive', subjectId: 's1', maxAttempts: 1 });
    await runDueJobs();
    expect((await rowOf('t.revive', 's1')).status).toBe('dead');

    fail = false;
    await retryDeadJob(db, id);
    expect(await rowOf('t.revive', 's1')).toMatchObject({ status: 'pending', attempts: 0 });
    await runDueJobs();
    expect((await rowOf('t.revive', 's1')).status).toBe('succeeded');
  });

  it('refuses to retry a job that is not dead', async () => {
    const { id } = await enqueueJob(db, { kind: 't.live', subjectId: 's1' });
    await expect(retryDeadJob(db, id)).rejects.toMatchObject({ httpStatus: 409 });
  });
});

describe('registerJobHandler', () => {
  it('refuses a second handler for the same kind (two owners for one job is a bug)', () => {
    handler('t.dup', async () => undefined);
    expect(() => registerJobHandler('t.dup', async () => undefined)).toThrow(/already registered/);
  });
});

describe('backoffMs', () => {
  it('grows exponentially and is capped', () => {
    expect(backoffMs(1)).toBeLessThan(backoffMs(2));
    expect(backoffMs(2)).toBeLessThan(backoffMs(3));
    expect(backoffMs(50)).toBe(backoffMs(60));
    expect(backoffMs(50)).toBeLessThanOrEqual(3_600_000);
  });
});
