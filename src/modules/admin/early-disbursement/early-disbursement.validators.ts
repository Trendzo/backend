import { z } from 'zod';
import { ApprovalFields } from '@/shared/approvals/fields.js';

export const IdParam = z.object({ id: z.string() });

export const ListDecisionsQuery = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'executed']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export const RejectBody = z.object({
  reason: z.string().trim().min(3).max(500),
});

export const ExecuteBody = ApprovalFields;
