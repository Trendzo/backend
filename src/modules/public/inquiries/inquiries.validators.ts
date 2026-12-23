import { z } from 'zod';
import { INQUIRY_KINDS } from '@/db/schema/website-inquiries.js';

const text = (max: number) => z.string().trim().max(max);

/** Extras the marketing forms send; only these keys are kept. */
const DetailsBody = z
  .object({
    store: text(120),
    area: text(120),
    sells: text(200),
  })
  .partial();

export const CreateInquiryBody = z.object({
  kind: z.enum(INQUIRY_KINDS),
  name: text(120).min(1),
  email: text(200).email(),
  phone: text(20).optional(),
  topic: text(120).optional(),
  message: text(5000).min(1),
  details: DetailsBody.optional(),
  /** Honeypot: real visitors never see it, so a value means a bot. */
  website: z.string().optional(),
});
export type CreateInquiryInput = z.infer<typeof CreateInquiryBody>;
