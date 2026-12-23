import { sql } from 'drizzle-orm';
import { index, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Every webhook delivery we have accepted, keyed by the gateway's own event id
 * (`X-Razorpay-Event-Id`, or a hash of the signed body when a gateway does not send one).
 *
 * Razorpay delivers at-least-once and retries any non-2xx for 24h. `processed_at` is stamped only
 * AFTER the handler succeeds, so a failed delivery (5xx) is re-run on the retry while a finished
 * one is acknowledged without re-running — a dedupe row written before the work must never turn a
 * retry of a failed handler into a silent 200.
 */
export const gatewayEvents = pgTable(
  'gateway_events',
  {
    eventId: text('event_id').primaryKey(),
    event: text('event').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true, mode: 'date' }),
    attempts: integer('attempts').notNull().default(1),
    lastError: text('last_error'),
  },
  (t) => ({
    unprocessedIdx: index('gateway_events_unprocessed_idx')
      .on(t.receivedAt)
      .where(sql`${t.processedAt} IS NULL`),
  }),
);
