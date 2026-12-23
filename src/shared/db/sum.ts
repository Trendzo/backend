import { sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';

/**
 * `coalesce(sum(col), 0)` that cannot overflow: Postgres sums integers into a bigint, but casting the result back
 * to `int` stops at 2.1 billion paise (21 million rupees), which a busy store's month passes. node-postgres returns
 * a bigint as a string, so it is read back as a JS number (exact up to 2^53 paise).
 */
export function sum(column: PgColumn): SQL<number> {
  return sql<number>`coalesce(sum(${column}), 0)::bigint`.mapWith(Number);
}
