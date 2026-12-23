/**
 * Idempotency of a counter request. A till retries when the answer is lost, and two tills can ring the same bill, so:
 *
 *   - the key is the STORE's own (another store's till can reuse a key without seeing or colliding with this one);
 *   - the lookup runs INSIDE the transaction, under an advisory lock on (store, key), so five identical calls at once
 *     become one sale and four replays instead of four unique-violation 500s;
 *   - the key is bound to the request that first used it (a hash of it): the same key on a different bill is a 409.
 */
import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { posSales } from '@/db/schema/index.js';
import type { Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';

/** Stable JSON: object keys sorted, `undefined` dropped, so the same request always has the same text. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export const requestHash = (request: unknown) => createHash('sha256').update(canonical(request)).digest('hex');

/** Take the key for the rest of the transaction and return the sale already written under it, if any. */
export async function claimKey(tx: Tx, storeId: string, key: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`pos-idem:${storeId}:${key}`}))`);
  return (
    (await tx.query.posSales.findFirst({
      where: and(eq(posSales.storeId, storeId), eq(posSales.idempotencyKey, key)),
    })) ?? null
  );
}

/** A request may replay only the request the key was first used for. (Sales from before the hash have none.) */
export function assertSameRequest(existing: { requestHash: string | null }, hash: string): void {
  if (existing.requestHash !== null && existing.requestHash !== hash) {
    throw new AppError(
      409,
      ErrorCode.IdempotencyConflict,
      'This idempotency key was already used for a different request',
    );
  }
}
