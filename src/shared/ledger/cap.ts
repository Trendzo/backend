/**
 * Hard ceiling on one admin-made money movement (wallet adjustment, loyalty adjustment, gift card).
 * Independent of maker-checker: approval lets a second admin agree to an amount, the cap says no one
 * can ask for more than this in a single action, so a typo or a stolen session cannot mint ₹2 crore.
 * The ceiling is a `platform_config` number; the code default applies until one is set.
 */
import { readConfigNumber } from '@/shared/config/read.js';
import type { Executor } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';

export const ADMIN_MONEY_CAPS = {
  walletAdjust: { key: 'wallet_adjust_cap_paise', fallbackPaise: 5_000_000 },
  loyaltyAdjust: { key: 'loyalty_adjust_cap_paise', fallbackPaise: 5_000_000 },
  giftCard: { key: 'gift_card_cap_paise', fallbackPaise: 2_500_000 },
} as const;

export async function assertWithinCap(
  exec: Pick<Executor, 'select'>,
  cap: (typeof ADMIN_MONEY_CAPS)[keyof typeof ADMIN_MONEY_CAPS],
  amountPaise: number,
  what: string,
): Promise<void> {
  const limit = await readConfigNumber(exec, cap.key, cap.fallbackPaise);
  if (Math.abs(amountPaise) > limit) {
    throw new AppError(
      422,
      ErrorCode.ValidationError,
      `${what} is limited to ₹${(limit / 100).toLocaleString('en-IN')} a time; split it or ask a platform admin to raise ${cap.key}`,
    );
  }
}
