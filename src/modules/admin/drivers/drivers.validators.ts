import { z } from 'zod';
import { ApprovalFields } from '@/shared/approvals/fields.js';

export const IdParam = z.object({ id: z.string() });

export const DepositParams = z.object({ id: z.string(), depositId: z.string() });

export const ListDriversQuery = z.object({
  q: z.string().optional(),
  status: z.enum(['active', 'inactive', 'suspended']).optional(),
});

export const ListDepositsQuery = z.object({
  status: z.enum(['pending', 'confirmed', 'rejected']).optional(),
});

/** Repay a driver the cash he paid out of pocket; the key names this one request. */
export const ReimburseBody = ApprovalFields.extend({
  amountPaise: z.number().int().positive(),
  idempotencyKey: z.string().trim().min(8).max(80),
  reason: z.string().trim().min(5).max(500),
});

/** Suspending a driver who holds the platform's cash needs an explicit yes. */
export const SuspendDriverBody = z.object({
  acknowledgeOutstandingCash: z.boolean().default(false),
  reason: z.string().trim().min(3).max(300).optional(),
});

export const DecideDepositBody = z.object({
  note: z.string().trim().max(300).optional(),
});
