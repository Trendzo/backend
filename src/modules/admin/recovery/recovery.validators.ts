import { z } from 'zod';
import { ApprovalFields } from '@/shared/approvals/fields.js';

export const IdParam = z.object({ id: z.string() });

export const ListRecoveriesQuery = z.object({
  status: z.enum(['planned', 'debited', 'failed', 'cancelled']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

/** Waiving a recovery gives money back to the retailer: it needs the same controls as paying it. */
export const CancelRecoveryBody = ApprovalFields.extend({
  reason: z.string().trim().min(5).max(500),
});
