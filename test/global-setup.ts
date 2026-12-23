/**
 * Vitest global setup: boot a throwaway embedded Postgres on :5434 (or TEST_PG_PORT), create the test DB,
 * and build its schema from the checked-in SQL migrations, the exact path production
 * deploys use (`applyMigrations`). A migration that cannot run on an empty database, or
 * a table the migrations never created, therefore fails the whole suite instead of
 * hiding behind a `drizzle-kit push` shortcut. `test/schema-parity.test.ts` proves the
 * result equals the Drizzle schema. Torn down after the run. Keep the URL here in sync
 * with `test.env.DATABASE_URL` in vitest.config.ts.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import { applyMigrations } from '../src/db/run-migrations.js';

const PORT = Number(process.env.TEST_PG_PORT ?? 5434);
const DB = 'closetx_test';
const URL = `postgresql://test:test@localhost:${PORT}/${DB}`;

export default async function setup() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'closetx-test-pg-'));
  const pgServer = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'test',
    password: 'test',
    port: PORT,
    persistent: false,
    // Production is UTF8. Without this a Windows host initdb's the cluster as WIN1252, which
    // cannot store the rupee sign (U+20B9) that notification / invoice text carries.
    initdbFlags: ['--encoding=UTF8'],
  });

  await pgServer.initialise();
  await pgServer.start();
  await pgServer.createDatabase(DB);

  const pool = new pg.Pool({ connectionString: URL, max: 1 });
  try {
    await applyMigrations(pool);
    // Migration 0094 stamps the settlement cut-over with "now". Tests age orders by backdating
    // deliveredAt (money-kit `closeOrder`), which would put every one of them before the cut-over,
    // so the suite starts with the cut-over at the epoch. Cut-over behaviour has its own test
    // that sets the value explicitly.
    await pool.query(
      `UPDATE platform_config SET value = to_jsonb('2000-01-01T00:00:00.000Z'::text) WHERE key = 'settlement_cutover_at'`,
    );
  } finally {
    await pool.end();
  }

  return async () => {
    await pgServer.stop();
    rmSync(dataDir, { recursive: true, force: true });
  };
}
