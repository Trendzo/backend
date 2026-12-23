/**
 * Maker-checker for money actions.
 *
 *   request  → admin A proposes the exact action (kind, subject, payload, amount) and why.
 *   decide   → admin B (never A) approves or rejects it.
 *   require  → the action runs inside its own transaction, presents the approval id, and
 *              consumes it. The approval only matches the exact payload it was granted for,
 *              works once, and expires.
 *
 * Below a per-kind threshold (`platform_config` key `approval_threshold_paise.<kind>`) one
 * admin may act directly, but must give a reason. A kind with no configured threshold fails
 * closed: every amount needs approval. The caller records the audit row (`recordAudit` with
 * `{ tx }`) so the audit trail commits with the action.
 */
import { createHash } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { moneyApprovals } from '@/db/schema/index.js';
import { readConfigNumber } from '@/shared/config/read.js';
import { casStatus, tryCasStatus } from '@/shared/db/cas.js';
import type { Executor } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';

export type MoneyApproval = typeof moneyApprovals.$inferSelect;

export const APPROVAL_TTL_MS = 24 * 60 * 60_000;
const MIN_REASON_CHARS = 5;
const LIVE = ['pending', 'approved'] as const;

export const approvalThresholdKey = (kind: string) => `approval_threshold_paise.${kind}`;

/** Deterministic JSON: object keys sorted at every depth, so key order never changes the hash. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function hashPayload(payload: unknown): string {
  return createHash('sha256').update(canonical(payload)).digest('hex');
}

function requireReason(reason: string | undefined, what: string): string {
  const trimmed = (reason ?? '').trim();
  if (trimmed.length < MIN_REASON_CHARS) {
    throw AppError.validation(`${what} needs a reason (at least ${MIN_REASON_CHARS} characters)`);
  }
  return trimmed;
}

// ── request ──────────────────────────────────────────────────────────────────

export type RequestApprovalInput = {
  kind: string;
  subjectId: string;
  payload: Record<string, unknown>;
  amountPaise: number;
  requestedBy: string;
  reason: string;
  ttlMs?: number;
};

const liveFor = (exec: Executor, kind: string, subjectId: string) =>
  exec
    .select()
    .from(moneyApprovals)
    .where(
      and(
        eq(moneyApprovals.kind, kind),
        eq(moneyApprovals.subjectId, subjectId),
        inArray(moneyApprovals.status, [...LIVE]),
      ),
    )
    .limit(1)
    .then((rows) => rows[0] ?? null);

/**
 * Open (or re-open) an approval request. Repeating an identical live request returns the
 * existing one; a different request for the same subject withdraws the earlier one, so there
 * is only ever one live approval per `(kind, subject)`.
 */
export async function requestApproval(
  exec: Executor,
  input: RequestApprovalInput,
): Promise<MoneyApproval> {
  const reason = requireReason(input.reason, 'An approval request');
  const hash = hashPayload(input.payload);
  const now = new Date();

  const existing = await liveFor(exec, input.kind, input.subjectId);
  if (existing) {
    const same = existing.payloadHash === hash && existing.amountPaise === input.amountPaise;
    if (same && existing.expiresAt > now) return existing;
    await tryCasStatus(exec, moneyApprovals, existing.id, [...LIVE], {
      status: same ? 'expired' : 'withdrawn',
    });
  }

  const [created] = await exec
    .insert(moneyApprovals)
    .values({
      id: newId(IdPrefix.MoneyApproval),
      kind: input.kind,
      subjectId: input.subjectId,
      payload: input.payload,
      payloadHash: hash,
      amountPaise: input.amountPaise,
      requestedBy: input.requestedBy,
      requestReason: reason,
      expiresAt: new Date(now.getTime() + (input.ttlMs ?? APPROVAL_TTL_MS)),
    })
    .onConflictDoNothing({
      target: [moneyApprovals.kind, moneyApprovals.subjectId],
      where: sql`${moneyApprovals.status} IN ('pending', 'approved')`,
    })
    .returning();
  if (created) return created;

  // Lost a race with another request for the same subject: reuse it if it is the same action.
  const winner = await liveFor(exec, input.kind, input.subjectId);
  if (winner && winner.payloadHash === hash && winner.amountPaise === input.amountPaise) return winner;
  throw new AppError(409, ErrorCode.InvalidState, 'Another approval request for this action was just opened');
}

// ── decide ───────────────────────────────────────────────────────────────────

export async function decideApproval(
  exec: Executor,
  input: { id: string; decision: 'approved' | 'rejected'; decidedBy: string; note?: string | undefined },
): Promise<MoneyApproval> {
  const [row] = await exec.select().from(moneyApprovals).where(eq(moneyApprovals.id, input.id)).limit(1);
  if (!row) throw AppError.notFound(`Approval ${input.id} not found`);
  if (row.requestedBy === input.decidedBy) {
    // Also a CHECK constraint, so a code path that forgets this still cannot self-approve.
    throw AppError.forbidden('You cannot decide your own approval request');
  }
  const now = new Date();
  if (row.status === 'pending' && row.expiresAt <= now) {
    await tryCasStatus(exec, moneyApprovals, row.id, 'pending', { status: 'expired' });
    throw new AppError(409, ErrorCode.InvalidState, 'This approval request has expired; ask for a new one');
  }
  return casStatus(exec, moneyApprovals, row.id, 'pending', {
    status: input.decision,
    decidedBy: input.decidedBy,
    decidedAt: now,
    decisionNote: input.note?.trim() || null,
  });
}

// ── require (at execution) ───────────────────────────────────────────────────

export type RequireApprovalInput = {
  kind: string;
  subjectId: string;
  payload: Record<string, unknown>;
  amountPaise: number;
  /** Required at or above the threshold. */
  approvalId?: string | undefined;
  /** Required below the threshold (a single admin acting alone must say why). */
  reason?: string | undefined;
  /**
   * The acting admin. When given and no approval was presented above the threshold, the request
   * for a second admin's approval is opened right away (on its own connection, so it survives
   * this transaction rolling back) and its id is returned in the error.
   */
  requestedBy?: string | undefined;
};

export type ApprovalOutcome =
  | { mode: 'direct'; reason: string }
  | { mode: 'approved'; approvalId: string };

/**
 * Gate a money action. Call inside the action's transaction (`exec` = the tx): consuming the
 * approval then commits or rolls back together with the action.
 */
export async function requireApproval(
  exec: Executor,
  input: RequireApprovalInput,
): Promise<ApprovalOutcome> {
  const threshold = await readConfigNumber(exec, approvalThresholdKey(input.kind), 0);
  if (input.amountPaise < threshold) {
    return { mode: 'direct', reason: requireReason(input.reason, 'This action') };
  }

  if (!input.approvalId) {
    if (!input.requestedBy) {
      throw new AppError(
        403,
        ErrorCode.ApprovalRequired,
        `This action needs a second admin's approval (amount is at or above the ${input.kind} threshold)`,
      );
    }
    const opened = await requestApproval(db, {
      kind: input.kind,
      subjectId: input.subjectId,
      payload: input.payload,
      amountPaise: input.amountPaise,
      requestedBy: input.requestedBy,
      reason: input.reason?.trim() || `Needs second-admin approval: ${input.kind}`,
    });
    throw new AppError(
      403,
      ErrorCode.ApprovalRequired,
      `This action needs a second admin's approval. Approval ${opened.id} has been requested: once another admin approves it, repeat the action with that approval id.`,
      { approvalId: opened.id },
    );
  }
  const [row] = await exec
    .select()
    .from(moneyApprovals)
    .where(eq(moneyApprovals.id, input.approvalId))
    .limit(1);
  if (!row) throw AppError.notFound(`Approval ${input.approvalId} not found`);

  const mismatch = (what: string) =>
    new AppError(409, ErrorCode.InvalidState, `Approval ${row.id} does not cover this action (${what})`);
  if (row.kind !== input.kind || row.subjectId !== input.subjectId) throw mismatch('different action');
  if (row.status !== 'approved') {
    throw new AppError(409, ErrorCode.InvalidState, `Approval ${row.id} is ${row.status}, not approved`);
  }
  if (row.expiresAt <= new Date()) throw mismatch('expired');
  if (row.amountPaise !== input.amountPaise || row.payloadHash !== hashPayload(input.payload)) {
    throw mismatch('the action changed after it was approved');
  }

  // Single use: exactly one concurrent executor wins this CAS.
  await casStatus(exec, moneyApprovals, row.id, 'approved', { status: 'consumed', consumedAt: new Date() });
  return { mode: 'approved', approvalId: row.id };
}
