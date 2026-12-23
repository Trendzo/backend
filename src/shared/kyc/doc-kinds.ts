/**
 * The one document vocabulary for verification. Which of these a store must (or may) upload
 * is admin-configured (settings `kyc_required_docs` / `kyc_optional_docs`); this list only
 * bounds what an upload may be called, because `kyc_documents.kind` is free-form text and
 * an unvalidated kind would silently insert an orphan row instead of filling a slot.
 */
import { z } from 'zod';

export const KYC_DOC_KINDS = [
  'gstin_certificate',
  'pan_card',
  'address_proof',
  'cancelled_cheque',
  'shop_act_license',
  'storefront_photo',
  'other',
] as const;

export type KycDocKind = (typeof KYC_DOC_KINDS)[number];

/** Zod enum for request validation: rejects any kind outside the canonical set. */
export const KycDocKindEnum = z.enum(KYC_DOC_KINDS);

const KYC_DOC_LABELS: Record<KycDocKind, string> = {
  gstin_certificate: 'GSTIN Certificate',
  pan_card: 'PAN Card',
  address_proof: 'Address Proof',
  cancelled_cheque: 'Cancelled Cheque',
  shop_act_license: 'Shop & Establishment License',
  storefront_photo: 'Storefront Photo',
  other: 'Other document',
};

/** Human label for a doc kind; falls back to a de-snake-cased form for legacy rows. */
export function kycDocLabel(kind: string): string {
  return (KYC_DOC_LABELS as Record<string, string>)[kind] ?? kind.replace(/_/g, ' ');
}

export const KYC_DOC_OPTIONS = KYC_DOC_KINDS.map((value) => ({ value, label: KYC_DOC_LABELS[value] }));
