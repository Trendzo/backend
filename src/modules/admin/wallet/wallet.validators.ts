import { z } from 'zod';
import { ApprovalFields } from '@/shared/approvals/fields.js';

export const IdParam = z.object({ id: z.string() });

export const ListWalletPayoutsQuery = z.object({
  status: z
    .enum(['pending_claim', 'awaiting_bank', 'paid', 'escheated', 'failed'])
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

/** Start paying a closed account's balance out: where it is going, with a second admin above the threshold. */
export const DisburseBody = ApprovalFields.extend({
  /** The beneficiary account the consumer gave support (e.g. "HDFC •••• 1234 / UPI id"). */
  bankAccountRef: z.string().trim().min(4).max(120),
});

/** The transfer left the bank: its reference, as on the statement. */
export const MarkPaidBody = z.object({ utr: z.string().trim().min(1).max(40) });

export const MarkFailedBody = z.object({ reason: z.string().trim().min(5).max(500) });

/** Keep an unclaimed balance once the claim window is over. */
export const EscheatBody = ApprovalFields;
