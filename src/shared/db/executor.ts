/**
 * The shape both `db` and a transaction handle (`db.transaction(async (tx) => …)`) satisfy.
 * Shared primitives take this so the caller decides whether the work joins its transaction.
 */
import type { db } from '@/db/client.js';

export type Executor = Pick<typeof db, 'select' | 'insert' | 'update' | 'delete' | 'execute'>;
