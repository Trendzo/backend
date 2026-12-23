/**
 * The one way checked-in SQL migrations are applied: `npm run db:migrate`, the deploy
 * workflow and the test database all go through `applyMigrations`.
 *
 * Why this exists instead of drizzle's stock `migrate()`: the stock migrator wraps every
 * pending migration in ONE transaction. Postgres refuses to use an enum value in the
 * transaction that added it ("unsafe use of new value"), and several migrations add an
 * enum value in one file and use it in the next (0073 -> 0074). Production only ever
 * worked because each deploy had a few pending migrations; a fresh database (new
 * environment, restore, test run) could not be built from the migrations at all. Here
 * each migration commits on its own, so the same files work on an empty database.
 *
 * Bookkeeping is byte-compatible with drizzle's (`drizzle.__drizzle_migrations`, sha256
 * of the file, journal `when` as created_at) so existing databases keep their history.
 * A migration is pending when its journal `when` is newer than the newest recorded row,
 * so a new journal entry MUST carry a `when` larger than every earlier one.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import type { Pool } from 'pg';

export const MIGRATIONS_FOLDER = resolve(process.cwd(), 'src/db/migrations');

const LOCK_KEY = 'closetx:db-migrate';
const TABLE = '"drizzle"."__drizzle_migrations"';

type Journal = { entries: { tag: string; when: number }[] };

/** Apply every pending migration in journal order. Returns the tags that were applied. */
export async function applyMigrations(
  pool: Pool,
  migrationsFolder: string = MIGRATIONS_FOLDER,
): Promise<string[]> {
  const migrations = readMigrationFiles({ migrationsFolder });
  const journal = JSON.parse(
    readFileSync(resolve(migrationsFolder, 'meta/_journal.json'), 'utf8'),
  ) as Journal;

  const client = await pool.connect();
  const applied: string[] = [];
  try {
    // Two deploys (or a deploy and a test run) must not interleave.
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [LOCK_KEY]);
    await client.query('CREATE SCHEMA IF NOT EXISTS "drizzle"');
    await client.query(
      `CREATE TABLE IF NOT EXISTS ${TABLE} (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`,
    );
    const last = await client.query<{ created_at: string | null }>(
      `SELECT created_at FROM ${TABLE} ORDER BY created_at DESC LIMIT 1`,
    );
    const lastMillis = last.rows[0]?.created_at == null ? null : Number(last.rows[0].created_at);

    for (const [i, migration] of migrations.entries()) {
      if (lastMillis !== null && lastMillis >= migration.folderMillis) continue;
      const tag = journal.entries[i]?.tag ?? migration.hash;
      try {
        await client.query('BEGIN');
        for (const statement of migration.sql) {
          if (statement.trim() !== '') await client.query(statement);
        }
        await client.query(`INSERT INTO ${TABLE} ("hash", "created_at") VALUES ($1, $2)`, [
          migration.hash,
          migration.folderMillis,
        ]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new Error(`Migration ${tag} failed: ${(error as Error).message}`, { cause: error });
      }
      applied.push(tag);
    }
    return applied;
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', [LOCK_KEY]).catch(() => undefined);
    client.release();
  }
}
