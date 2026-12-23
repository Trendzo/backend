/**
 * The shape both `db` and a transaction handle (`db.transaction(async (tx) => â€¦)`) satisfy.
 * Shared primitives take this so the caller decides whether the work joins its transaction.
 */
import type { db } from '@/db/client.js';

export type Executor = Pick<typeof db, 'select' | 'insert' | 'update' | 'delete' | 'execute'>;

/** A transaction handle (`db.transaction(async (tx) => …)`). */
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Either the pool or an open transaction — what a function takes when it may join the caller's. */
export type DbOrTx = typeof db | Tx;

/**
 * Run `fn` atomically, joining the caller's transaction when `exec` is one.
 *
 * On the pool this opens a transaction; on a `tx` it opens a SAVEPOINT. A throw therefore
 * rolls back exactly this unit of work (and propagates), and the caller's transaction —
 * if any — decides what happens to everything before it. This is what lets a money step
 * be correct on its own AND composable into a larger atomic operation (cancel + refund).
 */
export function inTransaction<T>(exec: DbOrTx, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return (exec as typeof db).transaction(fn);
}
