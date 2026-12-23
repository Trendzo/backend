import { desc } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { financeInvariantRuns } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { INVARIANT_CHECKS } from '@/shared/invariants/checks.js';
import { gatePasses, recordInvariantRun } from '@/shared/invariants/run.js';
import { withLeaderLock } from '@/shared/jobs/leader-lock.js';

/** Held while any run (the hourly job or an admin's "run now") is in flight, so two never overlap. */
export const INVARIANT_LOCK = 'finance-invariants';

const runView = (r: typeof financeInvariantRuns.$inferSelect) => ({
  id: r.id,
  trigger: r.trigger,
  startedAt: r.startedAt.toISOString(),
  finishedAt: r.finishedAt.toISOString(),
  gatedViolations: r.gatedViolations,
  erroredChecks: r.erroredChecks,
  gatePasses: gatePasses(r),
  results: r.results,
});

/** The latest run, the catalogue of checks (so a check that has never run still shows), and the recent trend. */
export async function overview() {
  const recent = await db.select().from(financeInvariantRuns).orderBy(desc(financeInvariantRuns.startedAt)).limit(30);
  return ok({
    checks: INVARIANT_CHECKS.map((c) => ({ key: c.key, title: c.title, rule: c.rule })),
    latest: recent[0] ? runView(recent[0]) : null,
    trend: recent.map((r) => ({
      id: r.id,
      startedAt: r.startedAt.toISOString(),
      gatedViolations: r.gatedViolations,
      erroredChecks: r.erroredChecks,
    })),
  });
}

export async function runNow() {
  const out = await withLeaderLock(INVARIANT_LOCK, () => recordInvariantRun({ trigger: 'manual', alert: true }));
  if (!out.ran) throw new AppError(409, ErrorCode.InvalidState, 'A finance check is already running; try again in a minute');
  return ok(runView({ ...out.value, results: out.value.results }));
}
