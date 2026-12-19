import { z } from 'zod';

export const IdParam = z.object({ id: z.string() });

export const PayoutListQuery = z.object({
  storeId: z.string().optional(),
  status: z.enum(['pending', 'processing', 'completed', 'failed', 'superseded', 'cancelled']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

/** Everything closed up to this instant is paid; it becomes the payout's cycle end. */
const cutoff = z.string().datetime({ offset: true });

export const PayoutPreviewBody = z.object({
  storeId: z.string().min(1),
  cutoff,
});

export const PayoutRunBody = z.object({
  storeId: z.string().min(1),
  cutoff,
  bankAccountId: z.string().min(1),
});

export const MarkCompleteBody = z.object({
  bankConfirmationRef: z.string().trim().min(1).max(80),
});

export const MarkFailedBody = z.object({
  reason: z.string().trim().min(1).max(500),
});

export const BillingCloseBody = z.object({
  period: z.string().regex(/^\d{4}-\d{2}$/, 'period must be YYYY-MM'),
});

export const BillingStatementsQuery = z.object({
  storeId: z.string().optional(),
  period: z
    .string()
    .regex(/^\d{4}-\d{2}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
