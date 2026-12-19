/**
 * Simulated money movement is a TEST affordance. It must never happen in production.
 *
 * Two paths used to fall into a fabricated success purely because the gateway was
 * inactive: a consumer card/UPI charge at placement and a refund disbursement whose source
 * ref was not a `pay_…` id (every COD refund). A production deploy with the Razorpay env
 * unset shipped orders for free and told customers their COD refund was complete.
 *
 * The capability is now INJECTED, not derived from an environment variable: it is off
 * unless something calls `enableMoneySimulation()`, and only the vitest setup file
 * (test/setup.ts) does. Nothing in `src/` calls it, so no environment, however
 * misconfigured, can switch simulated money on. (Production additionally refuses to boot
 * without the real gateway: config/production-readiness.ts.)
 *
 *  - 'immediate': the checkout "captures" at placement, like a gateway that confirms
 *                 synchronously. The suite default, so most flows stay one request.
 *  - 'deferred':  the order is born `pending` and waits for a capture, like Razorpay. For
 *                 tests of the awaiting-payment state (stale-pending sweep, verify, webhook).
 */
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { notifyAllAdmins } from '@/shared/notify-admins.js';

export type SimulationMode = 'immediate' | 'deferred';

let mode: SimulationMode | null = null;

/** Test setup only. */
export function enableMoneySimulation(next: SimulationMode = 'immediate'): void {
  mode = next;
}

export function simulatedMoneyAllowed(): boolean {
  return mode !== null;
}

/** True when a simulated checkout should settle inside the placement request. */
export function simulatedCaptureAtPlacement(): boolean {
  return mode === 'immediate';
}

/**
 * Fail closed, loudly, at any point where a simulated settlement WOULD have happened.
 * No-op outside production.
 */
export function assertNoSimulatedMoney(context: string): void {
  if (simulatedMoneyAllowed()) return;
  console.error(`[money-guard] simulated settlement blocked in production: ${context}`);
  void notifyAllAdmins({
    kind: 'system',
    title: 'Simulated money movement blocked in production',
    body: context,
  }).catch(() => undefined);
  throw new AppError(
    503,
    ErrorCode.PaymentFailed,
    'Payment processing is temporarily unavailable. Please try again shortly.',
  );
}
