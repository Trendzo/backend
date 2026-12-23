/**
 * Scheduled reconciliation: ask the gateway what it holds for a window and reconcile it against our
 * records, with no file and no human in the loop. The result is an ordinary settlement (source 'api')
 * whose discrepancies land in the same admin queue as an uploaded file's.
 *
 * Idempotent per (gateway, window): the database allows one API settlement for a window, so a repeat
 * tick, two instances, or a manual re-run cannot produce a second copy.
 */
import { and, eq } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { paymentSettlements } from '@/db/schema/index.js';
import { getGateway } from '@/shared/payments/gateway.js';
import { reconcileSettlement } from '@/shared/payments/reconcile.js';
import { createSettlement } from '@/shared/payments/settlement-entries.js';
import { notifyAllAdmins } from '@/shared/notify-admins.js';

const IST_OFFSET_MS = 5.5 * 3_600_000;
const DAY_MS = 24 * 3_600_000;

/** The IST calendar day `daysAgo` days before `now`, as a UTC [start, end) window. */
export function istDayWindow(now: Date, daysAgo: number): { from: Date; to: Date } {
  const istMidnight = Math.floor((now.getTime() + IST_OFFSET_MS) / DAY_MS) * DAY_MS - IST_OFFSET_MS;
  const from = new Date(istMidnight - daysAgo * DAY_MS);
  return { from, to: new Date(from.getTime() + DAY_MS) };
}

export type WindowResult = { settlementId: string; created: boolean };

export async function reconcileGatewayWindow(
  database: typeof Db,
  window: { from: Date; to: Date },
): Promise<WindowResult> {
  const gateway = getGateway();
  const existing = await database.query.paymentSettlements.findFirst({
    where: and(
      eq(paymentSettlements.gatewayName, gateway.name),
      eq(paymentSettlements.source, 'api'),
      eq(paymentSettlements.cycleStart, window.from),
      eq(paymentSettlements.cycleEnd, window.to),
    ),
    columns: { id: true },
  });
  if (existing) return { settlementId: existing.id, created: false };

  // Network first, outside the transaction.
  const entries = await gateway.fetchSettlementEntries(window);

  return database.transaction(async (tx) => {
    const { id } = await createSettlement(tx, {
      gatewayName: gateway.name,
      cycleStart: window.from,
      cycleEnd: window.to,
      fileRef: `api:${window.from.toISOString()}`,
      uploadedBy: 'system',
      source: 'api',
      entries,
    });
    await reconcileSettlement(tx, id);
    return { settlementId: id, created: true };
  });
}

/**
 * Reconcile the last `days` completed IST days that have not been reconciled yet (today is still
 * filling). Returns the settlements created. A failure on one day is reported and does not block the
 * others; the next tick retries it.
 */
export async function reconcileRecentDays(
  database: typeof Db,
  opts: { now?: Date; days?: number } = {},
): Promise<{ created: number; withDiscrepancies: number; failed: number }> {
  try {
    getGateway();
  } catch {
    return { created: 0, withDiscrepancies: 0, failed: 0 }; // no gateway configured: nothing to reconcile
  }
  const now = opts.now ?? new Date();
  let created = 0;
  let withDiscrepancies = 0;
  let failed = 0;
  for (let daysAgo = 1; daysAgo <= (opts.days ?? 3); daysAgo += 1) {
    try {
      const r = await reconcileGatewayWindow(database, istDayWindow(now, daysAgo));
      if (!r.created) continue;
      created += 1;
      const s = await database.query.paymentSettlements.findFirst({
        where: eq(paymentSettlements.id, r.settlementId),
        columns: { status: true },
      });
      if (s?.status === 'partial') {
        withDiscrepancies += 1;
        await notifyAllAdmins({
          kind: 'system',
          title: 'Payment reconciliation found differences',
          body: 'The gateway and our records disagree for a day — see the reconciliation queue.',
          deepLink: '/admin/payment-reconciliation',
          payload: { settlementId: r.settlementId },
        }).catch(() => undefined);
      }
    } catch (err) {
      failed += 1;
      console.error(`[reconcile] day -${daysAgo}: ${(err as Error).message}`);
    }
  }
  return { created, withDiscrepancies, failed };
}
