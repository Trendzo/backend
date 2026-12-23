/**
 * The single guard + upsert for a verification document upload (the retailer app, the web
 * dashboard and any admin-on-behalf upload all go through here, so the rule cannot drift).
 */
import { and, eq } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { kycDocuments } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { isDocumentEditable } from './state.js';

/** A document may only change while the cycle is a draft, overdue, or sent back and this one was flagged. */
export function assertDocumentEditable(cycleStatus: string, doc: { status: string } | undefined): void {
  if (isDocumentEditable(cycleStatus, doc)) return;
  throw new AppError(
    409,
    ErrorCode.VerificationLocked,
    cycleStatus === 'submitted'
      ? 'Your verification is under review. Wait for the outcome before changing documents.'
      : cycleStatus === 'changes_requested'
        ? 'Only the documents the reviewer flagged can be replaced.'
        : 'This verification is closed and is not accepting uploads.',
  );
}

/**
 * Upsert a document by kind. A re-upload of a rejected document returns it to
 * `pending_review`, which is what lets the retailer fix only what actually failed.
 */
export async function upsertKycDocument(
  database: typeof Db,
  cycleId: string,
  kind: string,
  url: string,
) {
  const existing = await database.query.kycDocuments.findFirst({
    where: and(eq(kycDocuments.reverificationId, cycleId), eq(kycDocuments.kind, kind)),
  });
  const now = new Date();
  if (existing) {
    const [doc] = await database
      .update(kycDocuments)
      .set({
        url,
        status: 'pending_review',
        uploadedAt: now,
        // A fresh file supersedes the previous review outcome.
        reviewedAt: null,
        reviewerNote: null,
      })
      .where(eq(kycDocuments.id, existing.id))
      .returning();
    return doc;
  }
  const [doc] = await database
    .insert(kycDocuments)
    .values({
      id: newId(IdPrefix.KycDocument),
      reverificationId: cycleId,
      kind,
      url,
      status: 'pending_review',
      uploadedAt: now,
    })
    .returning();
  return doc;
}
