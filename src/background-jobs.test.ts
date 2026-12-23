import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./shared/orders/routing.js', () => ({
  processAcceptanceWindowSweep: vi.fn(async () => ({ swept: 0, cancelled: 0 })),
}));
vi.mock('./shared/orders/door-visit.js', () => ({ processDoorWindowSweep: vi.fn(async () => 0) }));
vi.mock('./shared/orders/lifecycle-sweeps.js', () => ({ runLifecycleSweeps: vi.fn(async () => ({})) }));
// The leader lock is exercised against a real database in test/primitives/leader-lock.test.ts;
// here it is a pass-through so the loops can be driven with fake timers.
const leader = vi.hoisted(() => ({ lead: true }));
vi.mock('./shared/jobs/leader-lock.js', () => ({
  withLeaderLock: vi.fn(async (_key: string, fn: () => Promise<unknown>) =>
    leader.lead ? { ran: true, value: await fn() } : { ran: false },
  ),
}));
vi.mock('./shared/jobs/outbox.js', () => ({
  runDueJobs: vi.fn(async () => ({ claimed: 0, succeeded: 0, retried: 0, dead: 0, reclaimed: 0 })),
}));
vi.mock('./shared/jobs/handlers.js', () => ({ registerMoneyJobHandlers: vi.fn() }));
vi.mock('./shared/bulk-mockups/worker.js', () => ({ processBulkMockupQueue: vi.fn(async () => null) }));

import { startBackgroundJobs } from './background-jobs.js';
import { processBulkMockupQueue } from './shared/bulk-mockups/worker.js';
import { runLifecycleSweeps } from './shared/orders/lifecycle-sweeps.js';

const log = { info: vi.fn(), error: vi.fn() };

afterEach(() => {
  leader.lead = true;
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('startBackgroundJobs', () => {
  it('starts nothing when disabled', () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(globalThis, 'setInterval');
    const stop = startBackgroundJobs(log, false);
    vi.advanceTimersByTime(120_000);
    expect(spy).not.toHaveBeenCalled();
    expect(processBulkMockupQueue).not.toHaveBeenCalled();
    expect(runLifecycleSweeps).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('disabled'));
    stop();
  });

  it('runs every loop when enabled, and stop() clears them', () => {
    vi.useFakeTimers();
    const stop = startBackgroundJobs(log, true);
    vi.advanceTimersByTime(60_000);
    expect(runLifecycleSweeps).toHaveBeenCalledTimes(1);
    expect(processBulkMockupQueue).toHaveBeenCalledTimes(12);

    stop();
    vi.advanceTimersByTime(120_000);
    expect(runLifecycleSweeps).toHaveBeenCalledTimes(1);
    expect(processBulkMockupQueue).toHaveBeenCalledTimes(12);
  });

  it('a sweep skips its tick when another instance holds the leader lock', () => {
    vi.useFakeTimers();
    leader.lead = false;
    const stop = startBackgroundJobs(log, true);
    vi.advanceTimersByTime(60_000);
    expect(runLifecycleSweeps).not.toHaveBeenCalled();
    // The bulk-mockup worker claims jobs with SKIP LOCKED and is not leader-gated.
    expect(processBulkMockupQueue).toHaveBeenCalledTimes(12);
    stop();
  });
});
