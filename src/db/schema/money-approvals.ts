import { sql } from 'drizzle-orm';
import { bigint, check, index, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { moneyApprovalStatus } from './enums.js';
import { adminAccounts } from './identity.js';

/**
 * Maker-checker. A money action above its threshold (payout run, force-fail, wallet adjust,
 * hold release …) needs a SECOND admin to approve before it executes.
 *
 * Flow: admin A requests (`pending`, payload + its hash stored) → admin B approves → the
 * action runs presenting the approval id and consumes it (`consumed`) in the same
 * transaction. The approval is bound to `kind + subject_id + payload_hash`, so changing the
 * amount or target after approval invalidates it; `expires_at` bounds how long it is valid.
 *
 * The "approver is not the requester" rule is a CHECK constraint, not only application code.
 * At most one LIVE (pending/approved) approval exists per (kind, subject): a new request
 * withdraws the previous one.
 */
export const moneyApprovals = pgTable(
  'money_approvals',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    subjectId: text('subject_id').notNull(),
    /** What the approver is shown: the exact action about to run. */
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    /** sha256 of the canonical payload; the executed action must hash to the same value. */
    payloadHash: text('payload_hash').notNull(),
    amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
    status: moneyApprovalStatus('status').notNull().default('pending'),
    requestedBy: text('requested_by')
      .notNull()
      .references(() => adminAccounts.id),
    requestReason: text('request_reason').notNull(),
    decidedBy: text('decided_by').references(() => adminAccounts.id),
    decisionNote: text('decision_note'),
    decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'date' }),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => ({
    liveUq: uniqueIndex('money_approvals_live_uq')
      .on(t.kind, t.subjectId)
      .where(sql`${t.status} IN ('pending', 'approved')`),
    statusIdx: index('money_approvals_status_idx').on(t.status, t.createdAt),
    makerCheckerCheck: check(
      'money_approvals_maker_checker_check',
      sql`${t.decidedBy} IS NULL OR ${t.decidedBy} <> ${t.requestedBy}`,
    ),
    amountCheck: check('money_approvals_amount_check', sql`${t.amountPaise} >= 0`),
  }),
);
