import { z } from 'zod';
import { INQUIRY_KINDS, INQUIRY_STATUSES } from '@/db/schema/website-inquiries.js';

export const IdParam = z.object({ id: z.string().min(1).max(80) });

export const ListInquiriesQuery = z.object({
  status: z.enum(INQUIRY_STATUSES).optional(),
  kind: z.enum(INQUIRY_KINDS).optional(),
  q: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

export const UpdateInquiryBody = z
  .object({
    status: z.enum(INQUIRY_STATUSES).optional(),
    adminNote: z.string().trim().max(2000).nullable().optional(),
  })
  .refine((b) => b.status !== undefined || b.adminNote !== undefined, { message: 'Nothing to update' });
