/**
 * What a store tells us to get verified: the fields of an initial verification cycle's
 * `details`. One definition drives retailer validation, the admin per-field review, the
 * "required" setting and the apply-on-approval step, so a new field is added here once.
 *
 * Composite fields (address, bank) are reviewed and corrected as a unit.
 */
import { z } from 'zod';
import { EmailSchema, GstinSchema, StateCodeSchema } from '@/shared/validation/common.js';

const PanSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{5}[0-9]{4}[A-Z]$/, 'PAN must look like ABCDE1234F');

const IfscSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'IFSC must look like HDFC0001234');

export const AddressSchema = z.object({
  line: z.string().trim().min(5, 'Enter the full address').max(300),
  pincode: z.string().trim().regex(/^\d{6}$/, 'Pincode must be 6 digits'),
  stateCode: StateCodeSchema,
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export const BankSchema = z.object({
  accountHolder: z.string().trim().min(2).max(200),
  accountNumber: z.string().trim().regex(/^\d{6,20}$/, 'Account number must be 6-20 digits'),
  ifsc: IfscSchema,
});

export const VERIFICATION_FIELD_SCHEMAS = {
  registered_name: z.string().trim().min(2).max(200),
  owner_name: z.string().trim().min(2).max(120),
  email: EmailSchema,
  gstin: GstinSchema,
  pan: PanSchema,
  address: AddressSchema,
  bank: BankSchema,
} as const;

export type VerificationField = keyof typeof VERIFICATION_FIELD_SCHEMAS;
export const VERIFICATION_FIELDS = Object.keys(VERIFICATION_FIELD_SCHEMAS) as VerificationField[];

export const VERIFICATION_FIELD_LABELS: Record<VerificationField, string> = {
  registered_name: 'Registered business name',
  owner_name: 'Owner name',
  email: 'Email',
  gstin: 'GSTIN',
  pan: 'PAN',
  address: 'Store address & map pin',
  bank: 'Bank account',
};

export const VERIFICATION_FIELD_OPTIONS = VERIFICATION_FIELDS.map((value) => ({
  value,
  label: VERIFICATION_FIELD_LABELS[value],
}));

export type VerificationDetails = Partial<{
  [K in VerificationField]: z.infer<(typeof VERIFICATION_FIELD_SCHEMAS)[K]>;
}>;

export const isVerificationField = (k: string): k is VerificationField =>
  Object.prototype.hasOwnProperty.call(VERIFICATION_FIELD_SCHEMAS, k);

/** Partial body for saving a draft: each present field must be valid, absent ones are untouched. */
export const VerificationDetailsPatchSchema = z
  .object(VERIFICATION_FIELD_SCHEMAS)
  .partial()
  .strict();

/** Fields (of `required`) that `details` does not yet hold a valid value for. */
export function missingFields(
  details: Record<string, unknown>,
  required: readonly VerificationField[],
): VerificationField[] {
  return required.filter((f) => !VERIFICATION_FIELD_SCHEMAS[f].safeParse(details[f]).success);
}
