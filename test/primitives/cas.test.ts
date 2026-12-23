import { pgTable, text, integer } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db, pool } from '../../src/db/client.js';
import { casStatus, tryCasStatus } from '../../src/shared/db/cas.js';
import { AppError } from '../../src/shared/errors/app-error.js';

// A scratch table: the primitive must work on ANY table with (id, status), not just orders.
const widgets = pgTable('cas_test_widgets', {
  id: text('id').primaryKey(),
  status: text('status').notNull(),
  note: text('note'),
  hits: integer('hits').notNull().default(0),
});

async function seed(status = 'pending') {
  await pool.query('DELETE FROM cas_test_widgets');
  await pool.query('INSERT INTO cas_test_widgets (id, status) VALUES ($1, $2)', ['w1', status]);
}
const read = async () =>
  (await pool.query('SELECT status, note, hits FROM cas_test_widgets WHERE id = $1', ['w1'])).rows[0];

describe('casStatus', () => {
  beforeAll(async () => {
    await pool.query(
      'CREATE TABLE IF NOT EXISTS cas_test_widgets (id text PRIMARY KEY, status text NOT NULL, note text, hits integer NOT NULL DEFAULT 0)',
    );
  });
  afterAll(async () => {
    await pool.query('DROP TABLE IF EXISTS cas_test_widgets');
  });
  beforeEach(() => seed());

  it('moves the row when it is in the expected status and returns the updated row', async () => {
    const row = await casStatus(db, widgets, 'w1', 'pending', { status: 'done', note: 'ok' });
    expect(row).toMatchObject({ id: 'w1', status: 'done', note: 'ok' });
    expect(await read()).toMatchObject({ status: 'done', note: 'ok' });
  });

  it('accepts several source statuses', async () => {
    await seed('failed');
    await casStatus(db, widgets, 'w1', ['pending', 'failed'], { status: 'pending' });
    expect((await read()).status).toBe('pending');
  });

  it('throws 409 InvalidState and changes nothing when the row is in another status', async () => {
    await seed('done');
    const err = await casStatus(db, widgets, 'w1', 'pending', { status: 'cancelled' }).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err.httpStatus).toBe(409);
    expect(err.message).toContain("'done'");
    expect((await read()).status).toBe('done');
  });

  it('throws 404 when the row does not exist', async () => {
    const err = await casStatus(db, widgets, 'nope', 'pending', { status: 'done' }).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err.httpStatus).toBe(404);
  });

  it('tryCasStatus returns null instead of throwing on a lost race', async () => {
    expect(await tryCasStatus(db, widgets, 'w1', 'done', { status: 'x' })).toBeNull();
    expect(await tryCasStatus(db, widgets, 'w1', 'pending', { status: 'done' })).not.toBeNull();
    expect(await tryCasStatus(db, widgets, 'w1', 'pending', { status: 'done' })).toBeNull();
  });

  it('exactly one of many concurrent callers wins', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) =>
        casStatus(db, widgets, 'w1', 'pending', { status: 'done', note: `caller-${i}` }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const losers = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(losers).toHaveLength(11);
    expect(losers.every((l) => l.reason instanceof AppError && l.reason.httpStatus === 409)).toBe(true);
  });

  it('takes part in the caller transaction: a rollback undoes the move', async () => {
    await expect(
      db.transaction(async (tx) => {
        await casStatus(tx, widgets, 'w1', 'pending', { status: 'done' });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect((await read()).status).toBe('pending');
  });

  it('refuses a call that would not actually move the status (it would make the check meaningless)', async () => {
    await expect(casStatus(db, widgets, 'w1', 'pending', { note: 'x' } as never)).rejects.toThrow(TypeError);
    await expect(casStatus(db, widgets, 'w1', [], { status: 'done' })).rejects.toThrow(TypeError);
  });
});
