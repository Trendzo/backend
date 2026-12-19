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

/**
 * Maker-checker fields for every action that moves or commits payout money. At/above the
 * configured threshold a second admin's approval (`approvalId`) is required; below it the
 * acting admin must state a `reason`. See shared/approvals.
 */
export const ApprovalFields = z.object({
  approvalId: z.string().min(1).optional(),
  reason: z.string().trim().min(5).max(500).optional(),
});

export const PayoutRunBody = ApprovalFields.extend({
  storeId: z.string().min(1),
  cutoff,
  bankAccountId: z.string().min(1),
});

export const InitiateBody = ApprovalFields;

export const MarkCompleteBody = ApprovalFields.extend({
  /** The bank's UTR for the transfer, as shown on the bank statement. */
  bankConfirmationRef: z.string().trim().min(12).max(40),
});

export const CancelPayoutBody = z.object({ reason: z.string().trim().min(5).max(500) });

export const BankStatementBody = z.object({ csv: z.string().min(1).max(2_000_000) });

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

export const OwedQuery = z.object({ storeId: z.string().min(1).optional() });

export const ExceptionListQuery = z.object({
  status: z.enum(['open', 'resolved']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export const ResolveExceptionBody = z.object({ note: z.string().trim().min(5).max(1000) });

export const HistoricalRunBody = z.object({
  storeId: z.string().min(1),
  orderIds: z.array(z.string().min(1)).min(1).max(500),
  bankAccountId: z.string().min(1),
  /** Required at/above the approval threshold (a second admin approved this exact run). */
  approvalId: z.string().min(1).optional(),
  /** Required below it: a lone admin must say why. */
  reason: z.string().trim().min(5).max(500).optional(),
});
