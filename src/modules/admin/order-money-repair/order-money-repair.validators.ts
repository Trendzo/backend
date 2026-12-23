import { z } from 'zod';
import { ApprovalFields } from '@/shared/approvals/fields.js';

/**
 * `dryRun` defaults to true: the safe call is the one you get by sending nothing. A real run is a
 * money action (it creates gateway refunds), so it carries the maker-checker fields.
 */
export const RepairOrderMoneyBody = ApprovalFields.extend({
  dryRun: z.boolean().default(true),
});
