/**
 * Compare-and-swap on a status column.
 *
 * Read-then-update (`SELECT status … ; if ok UPDATE …`) lets two concurrent callers both
 * pass the check and both act: two payouts, two refunds, two accepts. This does the check
 * and the move in ONE statement — `UPDATE … WHERE id = $1 AND status IN (from) RETURNING *` —
 * so Postgres' row lock makes exactly one caller the winner and every other sees zero rows.
 *
 * Use `casStatus` when losing is an error (the caller gets a 409), `tryCasStatus` when
 * losing is a normal outcome (a worker claiming a job another worker already took).
 */
import { and, eq, inArray } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import type { Executor } from './executor.js';

/** Any table with a text-ish `id` and `status` column. */
export type CasTable = PgTable & { id: PgColumn; status: PgColumn };

type Set<T extends CasTable> = Partial<T['$inferInsert']>;

function normalise<T extends CasTable>(from: string | readonly string[], set: Set<T>): string[] {
  const sources = typeof from === 'string' ? [from] : [...from];
  if (sources.length === 0) {
    throw new TypeError('casStatus: `from` must name at least one status');
  }
  if ((set as { status?: unknown }).status === undefined) {
    // Without a status change two callers could both "win", which defeats the point.
    throw new TypeError('casStatus: `set` must include the new `status`');
  }
  return sources;
}

/** Move the row `from` → `set.status`. Returns the updated row, or null if it was not in `from`. */
export async function tryCasStatus<T extends CasTable>(
  exec: Executor,
  table: T,
  id: string,
  from: string | readonly string[],
  set: Set<T>,
): Promise<T['$inferSelect'] | null> {
  const sources = normalise(from, set);
  const rows = (await exec
    .update(table)
    .set(set as never)
    .where(and(eq(table.id, id), inArray(table.status, sources)))
    .returning()) as unknown as Array<T['$inferSelect']>;
  return rows[0] ?? null;
}

/**
 * As `tryCasStatus`, but a lost race is an error: 404 if the row does not exist, otherwise
 * 409 InvalidState naming the status it was actually in.
 */
export async function casStatus<T extends CasTable>(
  exec: Executor,
  table: T,
  id: string,
  from: string | readonly string[],
  set: Set<T>,
): Promise<T['$inferSelect']> {
  const won = await tryCasStatus(exec, table, id, from, set);
  if (won) return won;

  const [current] = await exec
    .select({ status: table.status })
    .from(table as PgTable)
    .where(eq(table.id, id))
    .limit(1);
  if (!current) throw AppError.notFound(`${id} not found`);
  const expected = typeof from === 'string' ? from : from.join(' | ');
  throw new AppError(
    409,
    ErrorCode.InvalidState,
    `${id} is '${String(current.status)}', expected '${expected}'`,
  );
}
