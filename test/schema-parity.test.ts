/**
 * The checked-in migrations must build exactly the schema the code (src/db/schema) expects.
 * The global setup already built `closetx_test` from migrations; here a second database is
 * built straight from the Drizzle schema with `drizzle-kit push` and the two catalogs are
 * compared. A failure means someone edited schema.ts without a migration (or the reverse):
 * add/adjust a hand-authored migration, do not weaken this test.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigrations } from '../src/db/run-migrations.js';
import { diffCatalogs, readCatalog } from './helpers/schema-catalog.js';

const BASE = 'postgresql://test:test@localhost:5434';
const REFERENCE_DB = 'parity_reference';
const BASELINE_GAP = resolve(process.cwd(), 'src/db/migrations/0090_baseline_gap_loyalty_community.sql');

const statementsOf = (file: string) =>
  readFileSync(file, 'utf8')
    .split('--> statement-breakpoint')
    .filter((s) => s.trim() !== '');

describe('migrations == drizzle schema', () => {
  const admin = new pg.Pool({ connectionString: `${BASE}/postgres`, max: 1 });
  const migrated = new pg.Pool({ connectionString: `${BASE}/closetx_test`, max: 1 });
  const reference = new pg.Pool({ connectionString: `${BASE}/${REFERENCE_DB}`, max: 1 });

  beforeAll(async () => {
    await admin.query(`DROP DATABASE IF EXISTS ${REFERENCE_DB}`);
    await admin.query(`CREATE DATABASE ${REFERENCE_DB}`);
    // Node directly, never npx: the test suite must not shell out through a package runner.
    execFileSync(process.execPath, ['node_modules/drizzle-kit/bin.cjs', 'push', '--force'], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: `${BASE}/${REFERENCE_DB}` },
      stdio: 'ignore',
    });
  }, 180_000);

  afterAll(async () => {
    await reference.end();
    await migrated.end();
    await admin.query(`DROP DATABASE IF EXISTS ${REFERENCE_DB}`);
    await admin.end();
  });

  it('has no structural drift', async () => {
    const drift = diffCatalogs(await readCatalog(migrated), await readCatalog(reference));
    expect(drift).toEqual([]);
  });

  it('is up to date: re-running the migrator applies nothing', async () => {
    expect(await applyMigrations(migrated)).toEqual([]);
  });

  it('0090 baseline-gap is a no-op on a database that already has every object (production)', async () => {
    // The reference DB was built by `push`, i.e. it looks like production: all objects exist.
    const before = await readCatalog(reference);
    for (const statement of statementsOf(BASELINE_GAP)) await reference.query(statement);
    expect(diffCatalogs(await readCatalog(reference), before)).toEqual([]);
  });

  it('0090 backfills balance_version_after for pre-existing loyalty rows', async () => {
    // Recreate the pre-0090 shape on a scratch DB: loyalty_transactions without the column.
    await admin.query('DROP DATABASE IF EXISTS parity_gap');
    await admin.query('CREATE DATABASE parity_gap');
    const gap = new pg.Pool({ connectionString: `${BASE}/parity_gap`, max: 1 });
    try {
      await applyMigrations(gap);
      await gap.query('ALTER TABLE loyalty_transactions DROP COLUMN balance_version_after');
      await gap.query(`INSERT INTO consumers (id, phone) VALUES ('c1', '9000000001')`);
      for (const [id, at, points, balance] of [
        ['t1', '2026-01-01', 10, 10],
        ['t2', '2026-01-02', 5, 15],
        ['t3', '2026-01-03', 7, 22],
      ] as const) {
        await gap.query(
          `INSERT INTO loyalty_transactions (id, consumer_id, kind, points, balance_after_points, at, actor_kind, idempotency_key)
           VALUES ($1, 'c1', 'earn', $2, $3, $4, 'system', 'parity:' || $1)`,
          [id, points, balance, at],
        );
      }
      for (const statement of statementsOf(BASELINE_GAP)) await gap.query(statement);
      const { rows } = await gap.query<{ id: string; v: number }>(
        'SELECT id, balance_version_after AS v FROM loyalty_transactions ORDER BY at',
      );
      expect(rows).toEqual([
        { id: 't1', v: 1 },
        { id: 't2', v: 2 },
        { id: 't3', v: 3 },
      ]);
    } finally {
      await gap.end();
      await admin.query('DROP DATABASE IF EXISTS parity_gap');
    }
  }, 60_000);
});
