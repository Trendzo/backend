import { z } from 'zod';
import { ApprovalFields } from '@/shared/approvals/fields.js';

export const IdParam = z.object({ id: z.string() });

export const CreateHoldBody = ApprovalFields.extend({
  storeId: z.string().min(1),
  disputeId: z.string().min(1),
  amountPaise: z.coerce.number().int().positive(),
  reason: z.string().trim().min(5).max(500),
});

export const ReleaseHoldBody = ApprovalFields.extend({
  /** Why the money is being released: shown to the retailer and stored on the hold. */
  reason: z.string().trim().min(5).max(500),
});

export const ListHoldsQuery = z.object({
  storeId: z.string().optional(),
  status: z.enum(['active', 'released']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
