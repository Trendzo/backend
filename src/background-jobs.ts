/**
 * Background loops started alongside the HTTP server: order acceptance-window
 * sweep, door-visit window sweep, the lifecycle sweeps (cancellations, refunds,
 * store pauses, notifications), the money outbox worker and the bulk-mockup worker.
 *
 * They act on real orders and money, so a non-primary deployment (a mirror or
 * standby pointed at a copy of production data) must not run them:
 * BACKGROUND_JOBS_ENABLED=false starts none of them. Default is on. On the primary,
 * every sweep also takes a leader lock (shared/jobs/leader-lock.ts) so only one instance
 * runs a given sweep at a time.
 */
import type { FastifyBaseLogger } from 'fastify';
import { env } from './config/env.js';
import { db } from './db/client.js';
import { processAcceptanceWindowSweep } from './shared/orders/routing.js';
import { processDoorWindowSweep } from './shared/orders/door-visit.js';
import { runLifecycleSweeps } from './shared/orders/lifecycle-sweeps.js';
import { processBulkMockupQueue } from './shared/bulk-mockups/worker.js';
import { sweepGuestWorkspaces } from './shared/guest/sweep.js';
import { sweepDeviceSessions } from './shared/sessions/device-session.js';
import { withLeaderLock } from './shared/jobs/leader-lock.js';
import { sweepUnreconciledDays } from './shared/pos/day-session.js';
import { sweepExpiredSpinPlays } from './shared/spin/issue-prize.js';
import { sweepClosedWallets } from './shared/wallet/closure.js';
import { registerMoneyJobHandlers } from './shared/jobs/handlers.js';
import { runDueJobs } from './shared/jobs/outbox.js';
import { reconcileRecentDays } from './shared/payments/reconcile-window.js';
import { recordInvariantRun } from './shared/invariants/run.js';
import { syncInFlightRefunds } from './shared/refunds/sync-in-flight.js';

const ACCEPTANCE_SWEEP_INTERVAL_MS = 60_000;
const DOOR_SWEEP_INTERVAL_MS = 60_000;
const LIFECYCLE_SWEEP_INTERVAL_MS = 60_000;
// Bulk-mockup queue polls fast — jobs are user-visible and the worker processes
// one at a time (re-entrancy-guarded), so an idle tick is cheap.
const BULK_MOCKUP_INTERVAL_MS = 5_000;
// Abandoned guest workspaces only age out over days; hourly is plenty.
// The money outbox is the only executor of post-commit money work; due jobs are
// near-real-time (a refund leg, an invoice), so poll fast. An idle tick is one cheap query.
const MONEY_JOBS_INTERVAL_MS = 5_000;
const GUEST_SWEEP_INTERVAL_MS = 60 * 60_000;
/** A day nobody closed is closed without a count once its IST date is over; hourly is plenty. */
const POS_DAY_SWEEP_INTERVAL_MS = 60 * 60_000;
/** Money that reaches a closed account's wallet (a refund in flight) joins its payout; hourly is plenty. */
const CLOSED_WALLET_SWEEP_INTERVAL_MS = 60 * 60_000;
/** A spin win nobody claimed gives its reserved prize stock back once its claim window is over. */
const SPIN_EXPIRY_SWEEP_INTERVAL_MS = 10 * 60_000;
// Reconciliation looks at COMPLETED IST days and is idempotent per day, so hourly just means a
// day that failed (gateway down) is retried soon after, and a finished day costs one cheap query.
const PAYMENT_RECON_INTERVAL_MS = 60 * 60_000;
/** The finance invariants are read-only sums over the money tables; hourly keeps a violation from sitting unseen for a day. */
const FINANCE_INVARIANTS_INTERVAL_MS = 60 * 60_000;

type JobLogger = Pick<FastifyBaseLogger, 'info' | 'error'>;

/** Start every background loop (unless disabled). Returns a stop function. */
export function startBackgroundJobs(
  log: JobLogger,
  enabled: boolean = env.BACKGROUND_JOBS_ENABLED === 'true',
): () => void {
  if (!enabled) {
    log.info('background jobs disabled (BACKGROUND_JOBS_ENABLED=false)');
    return () => {};
  }

  // The outbox worker below is the only thing that can run a queued job, so the handlers
  // must exist in exactly the processes that run it.
  registerMoneyJobHandlers();

  /**
   * One loop. `exclusive` loops run under a cluster-wide leader lock so two instances (a
   * rolling deploy, a replica) never run the same sweep at once; the loser skips the tick.
   * The bulk-mockup worker is the exception: it already claims jobs with FOR UPDATE SKIP
   * LOCKED, so it is safe — and wanted — on every instance.
   */
  const every = <T>(
    name: string,
    intervalMs: number,
    run: () => Promise<T>,
    report: (result: T) => void,
    exclusive = true,
  ) =>
    setInterval(() => {
      const work = exclusive
        ? withLeaderLock(name, run).then((r) => (r.ran ? report(r.value) : undefined))
        : run().then(report);
      work.catch((e) => log.error({ err: e }, `${name} failed`));
    }, intervalMs);

  const handles = [
    every('acceptance-sweep', ACCEPTANCE_SWEEP_INTERVAL_MS, processAcceptanceWindowSweep, (r) => {
      if (r.swept > 0) log.info({ swept: r.swept, cancelled: r.cancelled }, 'acceptance-sweep');
    }),
    every('door-window-sweep', DOOR_SWEEP_INTERVAL_MS, () => processDoorWindowSweep(db), (closed) => {
      if (closed > 0) log.info({ closed }, 'door-window-sweep');
    }),
    every('lifecycle-sweep', LIFECYCLE_SWEEP_INTERVAL_MS, () => runLifecycleSweeps(db), (c) => {
      if (Object.values(c).some((n) => n > 0)) log.info(c, 'lifecycle-sweep');
    }),
    every(
      'bulk-mockup-worker',
      BULK_MOCKUP_INTERVAL_MS,
      () => processBulkMockupQueue(db),
      (id) => {
        if (id) log.info({ jobId: id }, 'bulk-mockup-processed');
      },
      false,
    ),
    every('money-jobs', MONEY_JOBS_INTERVAL_MS, () => runDueJobs(), (r) => {
      if (r.claimed + r.reclaimed + r.dead > 0) log.info(r, 'money-jobs');
    }),
    // The net under a lost or disabled refund webhook: ask the gateway how long-pending refunds ended.
    every('refund-sync', PAYMENT_RECON_INTERVAL_MS, () => syncInFlightRefunds(db), (r) => {
      if (r.finished > 0) log.info(r, 'refund-sync');
    }),
    every('payment-reconciliation', PAYMENT_RECON_INTERVAL_MS, () => reconcileRecentDays(db), (r) => {
      if (r.created + r.failed > 0) log.info(r, 'payment-reconciliation');
    }),
    every('finance-invariants', FINANCE_INVARIANTS_INTERVAL_MS, () => recordInvariantRun({ trigger: 'schedule', alert: true }), (r) => {
      if (r.gatedViolations + r.erroredChecks > 0) log.info({ gated: r.gatedViolations, errored: r.erroredChecks }, 'finance-invariants');
    }),
    every('guest-sweep', GUEST_SWEEP_INTERVAL_MS, () => sweepGuestWorkspaces(db), (r) => {
      if (r.workspaces > 0) log.info(r, 'guest-sweep');
    }),
    every('device-session-sweep', GUEST_SWEEP_INTERVAL_MS, () => sweepDeviceSessions(), (r) => {
      if (r.idle + r.revoked > 0) log.info(r, 'device-session-sweep');
    }),
    every('pos-day-sweep', POS_DAY_SWEEP_INTERVAL_MS, () => sweepUnreconciledDays(db, new Date()), (closed) => {
      if (closed > 0) log.info({ closed }, 'pos-day-sweep');
    }),
    every('closed-wallet-sweep', CLOSED_WALLET_SWEEP_INTERVAL_MS, () => sweepClosedWallets(), (moved) => {
      if (moved > 0) log.info({ moved }, 'closed-wallet-sweep');
    }),
    every('spin-expiry-sweep', SPIN_EXPIRY_SWEEP_INTERVAL_MS, () => sweepExpiredSpinPlays(db), (expired) => {
      if (expired > 0) log.info({ expired }, 'spin-expiry-sweep');
    }),
  ];
  return () => handles.forEach((h) => clearInterval(h));
}
