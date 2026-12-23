import { z } from 'zod';
import { GstinValueSchema } from '@/shared/validation/gstin.js';

const fields = {
  name: z.string().trim().min(1).max(200),
  gstin: GstinValueSchema.nullable().optional(),
  /** Only for a supplier without a GSTIN; a GSTIN carries its own state. */
  stateCode: z.string().regex(/^\d{2}$/).optional(),
  phone: z.string().trim().max(20).nullable().optional(),
  address: z.string().trim().max(500).nullable().optional(),
  creditDays: z.number().int().min(0).max(365).optional(),
  openingBalancePaise: z.number().int().min(0).max(1_000_000_000_000).optional(),
};

export const CreateSupplierBody = z.object(fields).strict();
export const UpdateSupplierBody = z
  .object({ ...fields, name: fields.name.optional(), archived: z.boolean().optional() })
  .strict();
export const ListSuppliersQuery = z.object({ archived: z.enum(['true', 'false']).transform((v) => v === 'true').optional() });
