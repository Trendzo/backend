import { z } from 'zod';
import { ApprovalFields } from '@/shared/approvals/fields.js';

export const IdParam = z.object({ id: z.string() });

export const LoyaltyConfigUpdateSchema = z.object({
  // Each field is optional; only the keys present are updated.
  loyalty_point_value_paise: z.number().int().positive().optional(),
  loyalty_earn_rate_bp: z.number().int().nonnegative().max(100_000).optional(),
  min_redeemable_points: z.number().int().nonnegative().optional(),
  max_redeem_fraction_bp: z.number().int().nonnegative().max(10_000).optional(),
  welcome_points: z.number().int().nonnegative().optional(),
  referrer_points: z.number().int().nonnegative().optional(),
  referred_points: z.number().int().nonnegative().optional(),
  quiz_completion_points: z.number().int().nonnegative().optional(),
  daily_reward_table: z.array(z.number().int().nonnegative()).length(7).optional(),
});

export const ConsumerSearchQuery = z.object({
  email: z.string().email().optional(),
  phone: z.string().min(1).optional(),
});

/**
 * An admin-made wallet or points movement. The `idempotencyKey` names this one request: the same key sent
 * again (a retry, a double click) returns the movement already made instead of making it twice. `reason` is
 * mandatory and is what the customer's ledger shows; above the approval threshold `approvalId` is too.
 */
const AdminMovementFields = ApprovalFields.extend({
  idempotencyKey: z.string().trim().min(8).max(80),
  reason: z.string().trim().min(5).max(500),
});

export const WalletAdjustBody = AdminMovementFields.extend({
  /** Signed paise. Positive = credit; negative = debit. */
  amountPaise: z.number().int().refine((v) => v !== 0, 'Amount must be non-zero'),
});

export const LoyaltyAdjustBody = AdminMovementFields.extend({
  /** Signed points. Positive = credit; negative = debit. */
  points: z.number().int().refine((v) => v !== 0, 'Points must be non-zero'),
});
