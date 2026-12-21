/**
 * Start-up checks that only apply in production.
 *
 * Without a real payment gateway the app used to degrade silently: checkout simulated a
 * captured payment and refunds were marked complete with no money moving. The fix is to
 * refuse to start, so a misconfigured deploy fails its health check instead of taking
 * orders it cannot be paid for. Dev and test are untouched (they inject a test gateway).
 *
 * Pure (takes the env as an argument) so it is unit-testable; `server.ts` calls
 * `assertProductionReady(env)` before it listens. An unset NODE_ENV defaults to
 * 'production' in env.ts, so forgetting to set it can only make the checks stricter.
 */
import type { Env } from './env.js';

type Checked = Partial<Pick<
  Env,
  'NODE_ENV' | 'RAZORPAY_KEY_ID' | 'RAZORPAY_KEY_SECRET' | 'RAZORPAY_WEBHOOK_SECRET' | 'OTP_PROVIDER'
>>;

export function productionBootProblems(e: Checked): string[] {
  if (e.NODE_ENV !== 'production') return [];
  const problems: string[] = [];
  const need = (key: 'RAZORPAY_KEY_ID' | 'RAZORPAY_KEY_SECRET' | 'RAZORPAY_WEBHOOK_SECRET', why: string) => {
    if (!e[key]) problems.push(`${key} is required in production: ${why}`);
  };
  need('RAZORPAY_KEY_ID', 'without it checkout cannot take card/UPI payments');
  need('RAZORPAY_KEY_SECRET', 'without it payments cannot be verified or refunded');
  need('RAZORPAY_WEBHOOK_SECRET', 'without it capture webhooks are rejected and paid orders never confirm');
  if (e.OTP_PROVIDER === 'fake') problems.push("OTP_PROVIDER='fake' is for tests and cannot run in production");
  return problems;
}

/** Exit the process (non-zero) listing every problem; no-op when the environment is fit to run. */
export function assertProductionReady(e: Checked): void {
  const problems = productionBootProblems(e);
  if (problems.length === 0) return;
  console.error('Refusing to start: this production environment is not fit to move money.');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
