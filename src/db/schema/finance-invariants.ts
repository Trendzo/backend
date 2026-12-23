/**
 * One row per run of the finance invariant checker (shared/invariants). The row is the evidence: when the
 * checks ran, what each found, and how many violations are gated. `results` holds per-check counts and a few
 * sample ids, never the full id lists (a broken ledger can have thousands of rows; the samples are where to
 * start looking, the check's own query is how to list the rest).
 */
import { sql } from 'drizzle-orm';
import { check, index, integer, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

export type InvariantCheckResult = {
  key: string;
  /** Rows that break the rule and are covered by it (these gate a deploy). */
  count: number;
  /** The count is a lower bound: the check stopped reading at its row limit. */
  truncated: boolean;
  /** Rows that break the rule but pre-date it (informational: never gated, never alerted). */
  legacyCount: number | null;
  samples: Array<{ id: string; detail: Record<string, unknown> }>;
  /** The check could not run. A check that cannot prove zero is not zero. */
  error: string | null;
  ms: number;
};

export const financeInvariantRuns = pgTable(
  'finance_invariant_runs',
  {
    id: text('id').primaryKey(),
    trigger: text('trigger').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }).notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'date' }).notNull(),
    gatedViolations: integer('gated_violations').notNull(),
    erroredChecks: integer('errored_checks').notNull(),
    results: jsonb('results').$type<InvariantCheckResult[]>().notNull(),
  },
  (t) => ({
    startedIdx: index('finance_invariant_runs_started_idx').on(t.startedAt),
    triggerGuard: check('finance_invariant_runs_trigger', sql`${t.trigger} IN ('schedule', 'manual', 'gate')`),
    countsGuard: check('finance_invariant_runs_counts', sql`${t.gatedViolations} >= 0 AND ${t.erroredChecks} >= 0`),
  }),
);
