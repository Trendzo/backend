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
  | 'NODE_ENV'
  | 'RAZORPAY_KEY_ID'
  | 'RAZORPAY_KEY_SECRET'
  | 'RAZORPAY_WEBHOOK_SECRET'
  | 'OTP_PROVIDER'
  | 'PLATFORM_LEGAL_NAME'
  | 'PLATFORM_GSTIN'
  | 'PLATFORM_ADDRESS'
  | 'PLATFORM_STATE_CODE'
>>;

/** 2-digit state, 10-character PAN, entity number, 'Z', check character. */
export const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

export function productionBootProblems(e: Checked): string[] {
  if (e.NODE_ENV !== 'production') return [];
  const problems: string[] = [];
  const need = (key: 'RAZORPAY_KEY_ID' | 'RAZORPAY_KEY_SECRET' | 'RAZORPAY_WEBHOOK_SECRET', why: string) => {
    if (!e[key]) problems.push(`${key} is required in production: ${why}`);
  };
  need('RAZORPAY_KEY_ID', 'without it checkout cannot take card/UPI payments');
  need('RAZORPAY_KEY_SECRET', 'without it payments cannot be verified or refunded');
  need('RAZORPAY_WEBHOOK_SECRET', 'without it capture webhooks are rejected and paid orders never confirm');
  for (const key of ['PLATFORM_LEGAL_NAME', 'PLATFORM_GSTIN', 'PLATFORM_ADDRESS', 'PLATFORM_STATE_CODE'] as const) {
    if (!e[key]) problems.push(`${key} is required in production: ClosetX is the seller on its commission invoices`);
  }
  if (e.PLATFORM_GSTIN && !GSTIN_PATTERN.test(e.PLATFORM_GSTIN)) {
    problems.push('PLATFORM_GSTIN is not a valid GSTIN (15 characters)');
  }
  if (e.PLATFORM_GSTIN && e.PLATFORM_STATE_CODE && GSTIN_PATTERN.test(e.PLATFORM_GSTIN)) {
    // Stores carry the two-digit GST state code; the first two characters of a GSTIN are the same code.
    if (e.PLATFORM_STATE_CODE !== e.PLATFORM_GSTIN.slice(0, 2)) {
      problems.push('PLATFORM_STATE_CODE must be the two-digit state code at the start of PLATFORM_GSTIN');
    }
  }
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
