/**
 * ONE wire shape for a verification cycle, used by the admin and the retailer endpoints alike.
 * It merges what the cycle holds with what is currently REQUIRED (settings), so a document or
 * field the admin added to the requirements after the cycle was opened still shows up as
 * "missing", and nothing needs seeding.
 */
import { kycDocLabel, type KycDocKind } from './doc-kinds.js';
import { VERIFICATION_FIELD_LABELS } from './fields.js';
import type { Requirements } from './requirements.js';
import { isDocumentEditable, isFieldEditable } from './state.js';

export type KycCycleRow = {
  id: string;
  storeId: string;
  kind: 'initial' | 'renewal';
  status: string;
  dueAt: Date | null;
  gracePeriodEndsAt: Date | null;
  submittedAt: Date | null;
  decidedAt: Date | null;
  decidedByAccountId: string | null;
  decisionReason: string | null;
  lastVerifiedAt: Date | null;
  createdAt: Date;
  details: Record<string, unknown>;
  fieldReviews: Record<string, { status: 'ok' | 'needs_change'; note?: string | undefined }>;
  retailerNote: string | null;
  documents: Array<{
    id: string;
    kind: string;
    url: string | null;
    status: string;
    uploadedAt: Date | null;
    reviewedAt?: Date | null;
    reviewerNote?: string | null;
  }>;
};

export function shapeKycCycle(
  row: KycCycleRow,
  requirements: Requirements,
  store?: { legalName: string } | null,
) {
  const isInitial = row.kind === 'initial';

  const docKinds = new Map<string, boolean>(); // kind -> required
  for (const k of requirements.requiredDocs) docKinds.set(k, true);
  for (const k of requirements.optionalDocs) if (!docKinds.has(k)) docKinds.set(k, false);
  for (const d of row.documents) if (!docKinds.has(d.kind)) docKinds.set(d.kind, false);

  return {
    id: row.id,
    storeId: row.storeId,
    storeName: store?.legalName ?? null,
    kind: row.kind,
    status: row.status,
    dueAt: row.dueAt?.toISOString() ?? null,
    gracePeriodEndsAt: row.gracePeriodEndsAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    submittedAt: row.submittedAt?.toISOString() ?? null,
    decidedAt: row.decidedAt?.toISOString() ?? null,
    decidedByAccountId: row.decidedByAccountId,
    /** Why the cycle was sent back or declined: the retailer needs this to act on it. */
    decisionReason: row.decisionReason,
    retailerNote: row.retailerNote,
    lastVerifiedAt: row.lastVerifiedAt?.toISOString() ?? null,
    /** Business details are only part of an initial verification (renewals re-check documents). */
    fields: isInitial
      ? requirements.fields.map((key) => ({
          key,
          label: VERIFICATION_FIELD_LABELS[key],
          required: true,
          value: row.details[key] ?? null,
          review: row.fieldReviews[key] ?? null,
          editable: isFieldEditable(row, key),
        }))
      : [],
    documents: [...docKinds.entries()].map(([kind, required]) => {
      const d = row.documents.find((x) => x.kind === kind);
      return {
        id: d?.id ?? null,
        kind: kind as KycDocKind,
        label: kycDocLabel(kind),
        required,
        status: d?.status ?? 'missing',
        uploadedAt: d?.uploadedAt?.toISOString() ?? null,
        fileUrl: d?.url ?? null,
        /** Per-document review outcome: what the retailer must fix, and why. */
        reviewedAt: d?.reviewedAt?.toISOString() ?? null,
        reviewerNote: d?.reviewerNote ?? null,
        editable: isDocumentEditable(row.status, d),
      };
    }),
  };
}
