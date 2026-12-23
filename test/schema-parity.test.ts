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

const BASE = `postgresql://test:test@localhost:${process.env.TEST_PG_PORT ?? '5434'}`;
const REFERENCE_DB = 'parity_reference';
const BASELINE_GAP = resolve(process.cwd(), 'src/db/migrations/0090_baseline_gap_loyalty_community.sql');
const WALLET_LEDGER = resolve(process.cwd(), 'src/db/migrations/0122_wallet_loyalty_ledger_integrity.sql');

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

  it('0122 repairs wallet payouts written before its rules (paid without a UTR, empty, duplicate open)', async () => {
    await admin.query('DROP DATABASE IF EXISTS parity_gap');
    await admin.query('CREATE DATABASE parity_gap');
    const gap = new pg.Pool({ connectionString: `${BASE}/parity_gap`, max: 1 });
    try {
      await applyMigrations(gap);
      // Back to the pre-0122 payout shape: no UTR column, none of its constraints.
      await gap.query('ALTER TABLE wallet_transactions DROP CONSTRAINT wallet_transactions_ref_wallet_payout_id_wallet_payouts_id_fk');
      await gap.query('DROP INDEX wallet_payouts_open_consumer_idx');
      await gap.query('DROP INDEX wallet_payouts_utr_idx');
      await gap.query('ALTER TABLE wallet_payouts DROP CONSTRAINT wallet_payouts_balance_positive');
      await gap.query('ALTER TABLE wallet_payouts DROP CONSTRAINT wallet_payouts_paid_has_utr');
      await gap.query('ALTER TABLE wallet_payouts DROP COLUMN utr, DROP COLUMN failure_reason');
      await gap.query(`INSERT INTO consumers (id, phone) VALUES ('cp1', '9000000011'), ('cp2', '9000000012'), ('cp3', '9000000013')`);
      const insert = (id: string, consumer: string, status: string, balance: number, created: string, ends: string) =>
        gap.query(
          `INSERT INTO wallet_payouts (id, consumer_id, balance_paise, status, claim_window_ends_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)`,
          [id, consumer, balance, status, ends, created],
        );
      await insert('wp_paid', 'cp1', 'paid', 5000, '2026-01-01T00:00:00Z', '2026-04-01T00:00:00Z');
      await insert('wp_empty', 'cp2', 'pending_claim', 0, '2026-01-01T00:00:00Z', '2026-04-01T00:00:00Z');
      await insert('wp_old', 'cp3', 'pending_claim', 700, '2026-01-01T00:00:00Z', '2026-04-01T00:00:00Z');
      await insert('wp_new', 'cp3', 'pending_claim', 300, '2026-01-02T00:00:00Z', '2026-06-01T00:00:00Z');
      for (const statement of statementsOf(WALLET_LEDGER).filter((s) => s.includes('wallet_payouts'))) await gap.query(statement);
      const { rows } = await gap.query('SELECT id, status, balance_paise, utr FROM wallet_payouts ORDER BY id');
      expect(rows).toEqual([
        { id: 'wp_old', status: 'pending_claim', balance_paise: 1000, utr: null },
        { id: 'wp_paid', status: 'paid', balance_paise: 5000, utr: 'LEGACY-wp_paid' },
      ]);
      const { rows: window } = await gap.query(`SELECT claim_window_ends_at FROM wallet_payouts WHERE id = 'wp_old'`);
      expect(new Date(window[0].claim_window_ends_at).toISOString()).toBe('2026-06-01T00:00:00.000Z');
    } finally {
      await gap.end();
      await admin.query('DROP DATABASE IF EXISTS parity_gap');
    }
  }, 60_000);
});
