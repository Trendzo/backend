/**
 * The webhook receiver's ledger of deliveries, over `gateway_events`.
 *
 * Razorpay delivers at-least-once, in any order, and retries a non-2xx for 24 hours. So:
 *   begin  — record the delivery (or count another attempt) and say whether it already finished
 *   finish — stamp `processed_at`, ONLY after the handler succeeded
 *   fail   — keep the error; `processed_at` stays null so the retry runs the handler again
 *
 * A row written before the work and never un-written on failure is the bug this shape avoids: the
 * dedupe would turn the retry of a failed handler into a silent 200 and the capture would be lost.
 * Handlers must still be idempotent — two deliveries of one event can overlap, and nothing here
 * serialises them — which every settle/fail path already is (row-locked, flip-guarded).
 */
import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { DbOrTx } from '@/shared/db/executor.js';
import { gatewayEvents } from '@/db/schema/index.js';

/** The gateway's event id, or — when a gateway sends none — a hash of the signed body. */
export function gatewayEventId(headerValue: string | string[] | undefined, rawBody: Buffer): string {
  const fromHeader = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (fromHeader && fromHeader.trim()) return fromHeader.trim();
  return `body-${createHash('sha256').update(rawBody).digest('hex')}`;
}

export async function beginGatewayEvent(
  database: DbOrTx,
  input: { eventId: string; event: string },
): Promise<{ alreadyProcessed: boolean; attempt: number }> {
  const [row] = await database
    .insert(gatewayEvents)
    .values({ eventId: input.eventId, event: input.event })
    .onConflictDoUpdate({
      target: gatewayEvents.eventId,
      set: { attempts: sql`${gatewayEvents.attempts} + 1` },
    })
    .returning({ processedAt: gatewayEvents.processedAt, attempts: gatewayEvents.attempts });
  return { alreadyProcessed: row!.processedAt !== null, attempt: row!.attempts };
}

export async function finishGatewayEvent(database: DbOrTx, eventId: string): Promise<void> {
  await database
    .update(gatewayEvents)
    .set({ processedAt: new Date(), lastError: null })
    .where(eq(gatewayEvents.eventId, eventId));
}

export async function failGatewayEvent(database: DbOrTx, eventId: string, err: unknown): Promise<void> {
  await database
    .update(gatewayEvents)
    .set({ lastError: (err instanceof Error ? err.message : String(err)).slice(0, 1000) })
    .where(eq(gatewayEvents.eventId, eventId));
}
