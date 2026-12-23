import { sql } from 'drizzle-orm';
import { check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { moneyJobStatus } from './enums.js';

/**
 * Transactional outbox for work that must happen AFTER a money transaction commits but must
 * never be lost: render a PDF, issue an invoice, push a refund leg to the gateway, grant
 * loyalty points, notify.
 *
 * The business transaction inserts the job row in the SAME transaction as the change that
 * needs it, so "the change committed but the follow-up was never queued" cannot happen. One
 * worker (leader-locked, FOR UPDATE SKIP LOCKED) runs due jobs with backoff and moves a job
 * that keeps failing to `dead`, where it stays visible instead of being swallowed in a log.
 *
 * `(kind, subject_id)` is UNIQUE: enqueueing is idempotent, so a replayed request or a
 * double click can never schedule the same work twice. Handlers must still be idempotent —
 * delivery is at-least-once (a worker can die after the side effect, before marking done).
 */
export const moneyJobs = pgTable(
  'money_jobs',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    subjectId: text('subject_id').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>(),
    status: moneyJobStatus('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(8),
    nextRunAt: timestamp('next_run_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    /** Set while `running`; a job locked longer than the visibility timeout is reclaimed. */
    lockedAt: timestamp('locked_at', { withTimezone: true, mode: 'date' }),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => ({
    kindSubjectUq: uniqueIndex('money_jobs_kind_subject_uq').on(t.kind, t.subjectId),
    dueIdx: index('money_jobs_due_idx').on(t.nextRunAt).where(sql`${t.status} = 'pending'`),
    attentionIdx: index('money_jobs_attention_idx')
      .on(t.status, t.updatedAt)
      .where(sql`${t.status} IN ('running', 'dead')`),
    attemptsCheck: check('money_jobs_attempts_check', sql`${t.attempts} >= 0 AND ${t.maxAttempts} >= 1`),
  }),
);
