import { z } from 'zod';

/**
 * Maker-checker fields for every admin action that moves or commits money. At/above the
 * configured threshold a second admin's approval (`approvalId`) is required; below it the
 * acting admin must state a `reason`. See ./approvals.ts.
 */
export const ApprovalFields = z.object({
  approvalId: z.string().min(1).optional(),
  reason: z.string().trim().min(5).max(500).optional(),
});
