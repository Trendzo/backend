/**
 * One entry point for the refund-state safety net: ask the gateway how every long-pending refund
 * (a refund leg, an orphan's refund) ended. Read-only against the gateway — it never sends a refund.
 * Skips quietly when no gateway is configured.
 */
import type { db as Db } from '@/db/client.js';
import { getGateway } from '@/shared/payments/gateway.js';
import { syncInFlightOrphans } from '@/shared/payments/orphan-capture.js';
import { syncInFlightLegs } from '@/shared/refunds/tender-leg.js';

export async function syncInFlightRefunds(
  database: typeof Db,
  opts: { olderThanMs?: number } = {},
): Promise<{ checked: number; finished: number }> {
  try {
    getGateway();
  } catch {
    return { checked: 0, finished: 0 };
  }
  const legs = await syncInFlightLegs(database, opts);
  const orphans = await syncInFlightOrphans(database, opts);
  return { checked: legs.checked + orphans.checked, finished: legs.finished + orphans.finished };
}
