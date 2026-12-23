/**
 * Runs the finance invariant checks and keeps the evidence.
 *
 * Each check runs in its own read-only transaction with a statement timeout, so a slow or broken check cannot
 * hold locks, cannot write, and cannot hide the others: its failure is recorded as that check's `error`. A
 * check that cannot run has not proven zero, so an errored check fails the gate exactly like a violation.
 */
import { desc, lt, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { financeInvariantRuns, type InvariantCheckResult } from '@/db/schema/index.js';
import { newId } from '@/shared/ids.js';
import { notifyAllAdmins } from '@/shared/notify-admins.js';
import { INVARIANT_CHECKS, readThresholds, type InvariantCheck } from './checks.js';

const CHECK_TIMEOUT = '60s';
/** Runs older than this are dropped; the latest run and the trend over a quarter are all anyone reads. */
const RETENTION_DAYS = 90;

export type InvariantTrigger = 'schedule' | 'manual' | 'gate';

export type InvariantRun = {
  id: string;
  trigger: InvariantTrigger;
  startedAt: Date;
  finishedAt: Date;
  gatedViolations: number;
  erroredChecks: number;
  results: InvariantCheckResult[];
};

async function runCheck(check: InvariantCheck): Promise<InvariantCheckResult> {
  const started = Date.now();
  try {
    const { gated, legacyCount } = await db.transaction(
      async (tx) => {
        await tx.execute(sql`SELECT set_config('statement_timeout', ${CHECK_TIMEOUT}, true)`);
        return await check.run({ database: tx, thresholds: await readThresholds(tx) });
      },
      // One snapshot: a check that compares two reads must not see a payment land between them.
      { accessMode: 'read only', isolationLevel: 'repeatable read' },
    );
    return {
      key: check.key,
      count: gated.total,
      truncated: gated.total > gated.samples.length,
      legacyCount,
      samples: gated.samples,
      error: null,
      ms: Date.now() - started,
    };
  } catch (err) {
    return {
      key: check.key,
      count: 0,
      truncated: false,
      legacyCount: null,
      samples: [],
      error: err instanceof Error ? err.message : String(err),
      ms: Date.now() - started,
    };
  }
}

/** Run every check, one after another (they are heavy reads; running them in parallel only adds load). */
export async function runFinanceInvariants(): Promise<InvariantCheckResult[]> {
  const results: InvariantCheckResult[] = [];
  for (const check of INVARIANT_CHECKS) results.push(await runCheck(check));
  return results;
}

export const gatedTotal = (results: readonly InvariantCheckResult[]) => results.reduce((n, r) => n + r.count, 0);
export const erroredTotal = (results: readonly InvariantCheckResult[]) => results.filter((r) => r.error).length;
/** The deploy gate: zero violations AND every check actually ran. */
export const gatePasses = (run: Pick<InvariantRun, 'gatedViolations' | 'erroredChecks'>) =>
  run.gatedViolations === 0 && run.erroredChecks === 0;

/** Checks that got worse since the previous run: a first violation, a higher count, or a check that stopped running. */
function worsened(previous: readonly InvariantCheckResult[], current: readonly InvariantCheckResult[]) {
  const before = new Map(previous.map((r) => [r.key, r]));
  return current.filter((r) => {
    const was = before.get(r.key);
    if (r.error) return !was?.error;
    return r.count > (was?.error ? 0 : (was?.count ?? 0));
  });
}

/**
 * Run all checks, store the run, and (unless `alert` is off) tell every admin about checks that got WORSE. An
 * unchanged open violation is not re-announced every hour: it is on the Finance health page and fails the gate.
 */
export async function recordInvariantRun(opts: { trigger: InvariantTrigger; alert: boolean }): Promise<InvariantRun> {
  const startedAt = new Date();
  const [previous] = await db.select().from(financeInvariantRuns).orderBy(desc(financeInvariantRuns.startedAt)).limit(1);
  const results = await runFinanceInvariants();
  const run: InvariantRun = {
    id: newId('fir'),
    trigger: opts.trigger,
    startedAt,
    finishedAt: new Date(),
    gatedViolations: gatedTotal(results),
    erroredChecks: erroredTotal(results),
    results,
  };
  await db.insert(financeInvariantRuns).values(run);
  await db
    .delete(financeInvariantRuns)
    .where(lt(financeInvariantRuns.startedAt, new Date(Date.now() - RETENTION_DAYS * 86_400_000)));

  if (opts.alert) {
    const bad = worsened(previous?.results ?? [], results);
    if (bad.length > 0) {
      const titles = new Map(INVARIANT_CHECKS.map((c) => [c.key, c.title]));
      await notifyAllAdmins({
        kind: 'system',
        title: 'Finance health: a money check found a problem',
        body: bad
          .map((r) => `${titles.get(r.key) ?? r.key}: ${r.error ? `could not run (${r.error})` : `${r.count} row(s)`}`)
          .join('; ')
          .slice(0, 500),
        deepLink: '/admin/money?tab=health',
        payload: { runId: run.id, checks: bad.map((r) => r.key) },
      });
    }
  }
  return run;
}
