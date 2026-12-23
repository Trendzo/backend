import type { db as Db } from '@/db/client.js';
import { findLatestCycle, findOpenCycle } from './cycles.js';

/**
 * The one-line state of a store's verification, for `/retailer/me` (banner, gate, deep link).
 * `status` is the open cycle's, else the last decision's, else 'none' (a verified store with no renewal due).
 */
export async function verificationSummary(database: typeof Db, store: { id: string; verifiedAt: Date | null }) {
  const cycle = (await findOpenCycle(database, store.id)) ?? (store.verifiedAt ? null : await findLatestCycle(database, store.id));
  const flagged = cycle
    ? Object.values(cycle.fieldReviews).filter((r) => r.status === 'needs_change').length +
      cycle.documents.filter((d) => d.status === 'rejected').length
    : 0;
  return {
    verified: !!store.verifiedAt,
    status: cycle?.status ?? 'none',
    kind: cycle?.kind ?? null,
    flagged,
    dueAt: cycle?.dueAt?.toISOString() ?? null,
  };
}
