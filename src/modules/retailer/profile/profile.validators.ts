import { z } from 'zod';
import { StoreLocationBody } from '@/modules/auth/retailer-auth.validators.js';

export const AcceptTermsBody = z.object({ version: z.string().trim().min(1).max(64) });

export const PatchProfileBody = z.object({
  contactPhone: z.string().trim().max(20).nullish(),
  managerName: z.string().trim().max(120).nullish(),
  galleryImageUrls: z.array(z.string().url()).max(10).nullish(),
  gstScheme: z.enum(['regular', 'composition']).optional(),
  gstFilingFrequency: z.enum(['monthly', 'quarterly']).optional(),
  /** Pinned store location (map drop-pin / current location). Only while the store is unverified. */
  location: StoreLocationBody.optional(),
});
