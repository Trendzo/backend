/**
 * The consumer's delivery OTP and the reverse-pickup collect OTP — one implementation, one
 * policy: the stored code is the ONLY accepted proof.
 *
 * There is no QA code and no "legacy order, accept anything" path. Both existed (a `1111`
 * accepted outside production, and an order with no stored OTP accepting any value) and
 * made the proof of handover — which releases payment and stock — decorative. Orders that
 * pre-dated delivery OTPs were given a real one by migration 0092; every new non-pickup
 * order mints one at placement, so a missing code now means "cannot be delivered", never
 * "anything goes". Pickup orders never reach these checks (they use the pickup code).
 *
 * The reverse-pickup COLLECT OTP is a different secret for a different door and actor; it
 * shares only this comparison.
 */
import { timingSafeEqual } from 'node:crypto';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';

/** True only when `expected` is a real stored code and `submitted` is exactly it. */
export function otpMatches(
  expected: string | null | undefined,
  submitted: string | undefined,
): boolean {
  if (!expected || submitted === undefined) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(submitted);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Throw 403 unless `submitted` is the order's delivery OTP. */
export function assertDeliveryOtp(
  order: { deliveryOtp: string | null },
  submitted: string | undefined,
): void {
  if (!otpMatches(order.deliveryOtp, submitted)) {
    throw new AppError(403, ErrorCode.ValidationError, 'Delivery OTP missing or incorrect');
  }
}

/** Throw 403 unless `submitted` is the reverse-pickup task's collect OTP. */
export function assertCollectOtp(
  task: { collectOtp: string | null },
  submitted: string | undefined,
): void {
  if (!otpMatches(task.collectOtp, submitted)) {
    throw new AppError(403, ErrorCode.ValidationError, 'Collection OTP missing or incorrect');
  }
}
