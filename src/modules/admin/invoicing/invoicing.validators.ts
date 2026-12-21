import { z } from 'zod';

export const GenerateGstReturnBody = z.object({
  period: z.string().regex(/^\d{4}-\d{2}$/, 'Period must be YYYY-MM'),
  kind: z.enum(['gstr1', 'gstr3b', 'tcs_reconciliation']),
});

export const IssueInvoiceBody = z.object({
  orderId: z.string().trim().min(1),
  kind: z.enum(['tax_invoice', 'supplementary_invoice']).default('tax_invoice'),
  heldItemId: z.string().trim().min(1).optional(),
});

export const IssueCreditNoteBody = z.object({
  refundId: z.string().trim().min(1),
  reason: z.string().trim().min(1).max(500),
});

export const IssueCommissionInvoiceBody = z.object({
  payoutId: z.string().trim().min(1),
});
