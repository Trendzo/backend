/** Apply checked-in SQL migrations. See `run-migrations.ts` for why this is not drizzle's `migrate()`. */
import 'dotenv/config';
import pg from 'pg';
import { applyMigrations } from './run-migrations.js';

const targetUrl = process.env['MIGRATION_DATABASE_URL'] || process.env['DATABASE_URL'];
if (!targetUrl) throw new Error('Set MIGRATION_DATABASE_URL or DATABASE_URL before migrating');
const pool = new pg.Pool({ connectionString: targetUrl, max: 1 });

try {
  const applied = await applyMigrations(pool);
  // eslint-disable-next-line no-console -- CLI progress belongs on stdout.
  console.log(
    applied.length > 0
      ? `Database migrations applied: ${applied.join(', ')}`
      : 'Database is up to date.',
  );
} catch (error) {
  console.error('Database migration failed:', error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
