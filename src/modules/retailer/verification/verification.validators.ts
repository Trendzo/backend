import { z } from 'zod';
import { KycDocKindEnum } from '@/shared/kyc/doc-kinds.js';
import { VerificationDetailsPatchSchema } from '@/shared/kyc/fields.js';

export const DetailsBody = VerificationDetailsPatchSchema.refine((b) => Object.keys(b).length > 0, {
  message: 'Nothing to update',
});
export const DocumentParam = z.object({ kind: KycDocKindEnum });
export const DocumentBody = z.object({ url: z.string().url() });
export const SubmitBody = z.object({ note: z.string().trim().max(1000).optional() });
