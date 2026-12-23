import { z } from 'zod';

export const ListOrphansQuery = z.object({
  status: z.enum(['open', 'refund_initiated', 'refunded', 'refund_failed', 'resolved_manually']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export const ResolveOrphanBody = z.object({
  note: z.string().trim().min(3).max(500),
});
