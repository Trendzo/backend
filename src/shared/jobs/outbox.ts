/**
 * Transactional outbox — the single executor for post-commit money work.
 *
 * Why: after a money transaction commits there is follow-up work (render the invoice PDF,
 * push a refund leg to the gateway, grant loyalty, notify). Doing it inline in a
 * `try { … } catch { console.error }` means a crash or an exception silently loses it, and
 * the only repair is a second sweep that re-derives what was missed — two executors for
 * one job. Instead the business transaction calls `enqueueJob(tx, …)`: the job row commits
 * or rolls back WITH the change, and this worker is the only thing that ever runs it.
 *
 * Guarantees: at-least-once delivery, so handlers MUST be idempotent. A failing job is
 * retried with exponential backoff; after `maxAttempts` it is `dead` (visible, alerting,
 * retryable by an admin via `retryDeadJob`) — never swallowed. A worker that dies mid-job
 * leaves it `running`; the next tick reclaims it after the visibility timeout.
 */
import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { moneyJobs } from '@/db/schema/index.js';
import { casStatus, tryCasStatus } from '@/shared/db/cas.js';
import type { Executor } from '@/shared/db/executor.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { notifyAllAdmins } from '@/shared/notify-admins.js';

export type MoneyJob = typeof moneyJobs.$inferSelect;
export type JobHandler = (job: MoneyJob) => Promise<void>;

const DEFAULT_LIMIT = 10;
/** A job `running` longer than this belongs to a dead worker. Longer than any handler timeout. */
const VISIBILITY_MS = 10 * 60_000;
const JOB_TIMEOUT_MS = 2 * 60_000;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_CAP_MS = 60 * 60_000;

/** 30s, 1m, 2m, 4m … capped at 1h. `attempt` is the number of attempts already made (>= 1). */
export function backoffMs(attempt: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1), BACKOFF_CAP_MS);
}

// ── Handler registry ─────────────────────────────────────────────────────────

const handlers = new Map<string, JobHandler>();

/**
 * Register the one handler that owns a job kind. Returns an unregister function (tests).
 * A second registration for the same kind throws: two owners of one job is a bug.
 */
export function registerJobHandler(kind: string, handler: JobHandler): () => void {
  if (handlers.has(kind)) throw new Error(`Job handler for '${kind}' is already registered`);
  handlers.set(kind, handler);
  return () => {
    if (handlers.get(kind) === handler) handlers.delete(kind);
  };
}

// ── Enqueue / retry ──────────────────────────────────────────────────────────

export type EnqueueInput = {
  kind: string;
  subjectId: string;
  payload?: Record<string, unknown>;
  /** Not before this time. Defaults to now. */
  runAt?: Date;
  maxAttempts?: number;
};

/**
 * Queue a job. Pass the business transaction as `exec` so the job commits or rolls back
 * with the change that needs it. Idempotent on `(kind, subjectId)`: queuing the same work
 * twice returns the existing job with `created: false`.
 */
export async function enqueueJob(
  exec: Executor,
  input: EnqueueInput,
): Promise<{ id: string; created: boolean }> {
  const [inserted] = await exec
    .insert(moneyJobs)
    .values({
      id: newId(IdPrefix.MoneyJob),
      kind: input.kind,
      subjectId: input.subjectId,
      payload: input.payload ?? null,
      nextRunAt: input.runAt ?? new Date(),
      ...(input.maxAttempts !== undefined ? { maxAttempts: input.maxAttempts } : {}),
    })
    .onConflictDoNothing({ target: [moneyJobs.kind, moneyJobs.subjectId] })
    .returning({ id: moneyJobs.id });
  if (inserted) return { id: inserted.id, created: true };

  const [existing] = await exec
    .select({ id: moneyJobs.id })
    .from(moneyJobs)
    .where(and(eq(moneyJobs.kind, input.kind), eq(moneyJobs.subjectId, input.subjectId)))
    .limit(1);
  if (!existing) throw new Error(`enqueueJob: conflict on ${input.kind}/${input.subjectId} but no row found`);
  return { id: existing.id, created: false };
}

/** Admin action: put a dead job back in the queue with a fresh attempt budget. */
export async function retryDeadJob(exec: Executor, id: string): Promise<MoneyJob> {
  const now = new Date();
  return casStatus(exec, moneyJobs, id, 'dead', {
    status: 'pending',
    attempts: 0,
    nextRunAt: now,
    lockedAt: null,
    updatedAt: now,
  });
}

// ── Worker ───────────────────────────────────────────────────────────────────

export type RunOptions = {
  limit?: number;
  /** Injectable clock (tests). */
  now?: Date;
  jobTimeoutMs?: number;
  visibilityMs?: number;
};

export type RunResult = {
  claimed: number;
  succeeded: number;
  retried: number;
  dead: number;
  reclaimed: number;
};

const describeError = (err: unknown): string =>
  (err instanceof Error ? err.message : String(err)).slice(0, 2000);

async function alertDead(job: MoneyJob, reason: string): Promise<void> {
  // The `dead` row is the durable signal (admin desk, Phase 8 invariant); this is a nudge,
  // so a failure to notify is logged but must not stop the worker.
  await notifyAllAdmins({
    kind: 'system',
    title: 'Money job failed permanently',
    body: `${job.kind} / ${job.subjectId}: ${reason}`,
    payload: { jobId: job.id, kind: job.kind, subjectId: job.subjectId },
  }).catch((err) => console.error(`[outbox] could not alert admins about dead job ${job.id}:`, err));
}

/** Jobs a dead worker left `running`: back to the queue, or dead if it has no attempts left. */
async function reclaimStuck(now: Date, visibilityMs: number): Promise<{ reclaimed: number; dead: number }> {
  const cutoff = new Date(now.getTime() - visibilityMs);
  const stuck = and(eq(moneyJobs.status, 'running'), lte(moneyJobs.lockedAt, cutoff));

  const dead = await db
    .update(moneyJobs)
    .set({
      status: 'dead',
      lockedAt: null,
      lastError: 'worker died mid-run and the attempt budget is exhausted',
      updatedAt: now,
    })
    .where(and(stuck, sql`${moneyJobs.attempts} >= ${moneyJobs.maxAttempts}`))
    .returning();
  for (const job of dead) await alertDead(job, 'worker died mid-run and the attempt budget is exhausted');

  const requeued = await db
    .update(moneyJobs)
    .set({
      status: 'pending',
      lockedAt: null,
      nextRunAt: now,
      lastError: 'worker died mid-run; reclaimed',
      updatedAt: now,
    })
    .where(and(stuck, sql`${moneyJobs.attempts} < ${moneyJobs.maxAttempts}`))
    .returning({ id: moneyJobs.id });

  return { reclaimed: requeued.length, dead: dead.length };
}

/** Claim up to `limit` due jobs. FOR UPDATE SKIP LOCKED: concurrent workers get disjoint sets. */
async function claimDue(now: Date, limit: number): Promise<MoneyJob[]> {
  return db.transaction(async (tx) => {
    const due = await tx
      .select({ id: moneyJobs.id })
      .from(moneyJobs)
      .where(and(eq(moneyJobs.status, 'pending'), lte(moneyJobs.nextRunAt, now)))
      .orderBy(asc(moneyJobs.nextRunAt))
      .limit(limit)
      .for('update', { skipLocked: true });
    if (due.length === 0) return [];
    return tx
      .update(moneyJobs)
      .set({
        status: 'running',
        lockedAt: now,
        attempts: sql`${moneyJobs.attempts} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          inArray(
            moneyJobs.id,
            due.map((d) => d.id),
          ),
          eq(moneyJobs.status, 'pending'),
        ),
      )
      .returning();
  });
}

async function runWithTimeout(job: MoneyJob, handler: JobHandler, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      handler(job),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Job ${job.kind} timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Run one tick: reclaim stuck jobs, claim due ones, run each, record the outcome. */
export async function runDueJobs(opts: RunOptions = {}): Promise<RunResult> {
  const now = opts.now ?? new Date();
  const result: RunResult = { claimed: 0, succeeded: 0, retried: 0, dead: 0, reclaimed: 0 };

  const stuck = await reclaimStuck(now, opts.visibilityMs ?? VISIBILITY_MS);
  result.reclaimed = stuck.reclaimed;
  result.dead += stuck.dead;

  const jobs = await claimDue(now, opts.limit ?? DEFAULT_LIMIT);
  result.claimed = jobs.length;

  for (const job of jobs) {
    try {
      const handler = handlers.get(job.kind);
      if (!handler) throw new Error(`No handler registered for job kind '${job.kind}'`);
      await runWithTimeout(job, handler, opts.jobTimeoutMs ?? JOB_TIMEOUT_MS);
      await tryCasStatus(db, moneyJobs, job.id, 'running', {
        status: 'succeeded',
        lockedAt: null,
        lastError: null,
        completedAt: now,
        updatedAt: now,
      });
      result.succeeded += 1;
    } catch (err) {
      const reason = describeError(err);
      if (job.attempts >= job.maxAttempts) {
        await tryCasStatus(db, moneyJobs, job.id, 'running', {
          status: 'dead',
          lockedAt: null,
          lastError: reason,
          updatedAt: now,
        });
        result.dead += 1;
        await alertDead(job, reason);
      } else {
        await tryCasStatus(db, moneyJobs, job.id, 'running', {
          status: 'pending',
          lockedAt: null,
          lastError: reason,
          nextRunAt: new Date(now.getTime() + backoffMs(job.attempts)),
          updatedAt: now,
        });
        result.retried += 1;
      }
    }
  }
  return result;
}
