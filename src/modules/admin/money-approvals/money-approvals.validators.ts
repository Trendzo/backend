import { z } from 'zod';

export const IdParam = z.object({ id: z.string().min(1) });

export const ListApprovalsQuery = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'expired', 'consumed', 'withdrawn']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export const DecideBody = z.object({
  note: z.string().trim().max(500).optional(),
});

export const RejectBody = z.object({
  note: z.string().trim().min(3).max(500),
});
