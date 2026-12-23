import { desc, eq } from 'drizzle-orm';
import type { z } from 'zod';

type Auth = AccessTokenPayload;
import { db } from '@/db/client.js';
import { gstReturnFiles } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { newId } from '@/shared/ids.js';
import { recordAudit } from '@/shared/audit.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { getSignedReadUrl, isStorageConfigured, uploadObject } from '@/shared/storage/index.js';
import {
  issueCreditNoteForRefund,
  issueInvoiceForOrder,
} from '@/shared/invoicing/issuance.js';
import { createGstExport, listGstExports } from '@/shared/gst-portal/export-pack.js';
import { buildGstr1ForPeriod, gstr1ToCsv } from '@/shared/invoicing/gstr1.js';
import { repairDocuments } from '@/shared/invoicing/repair-documents.js';
import { generateTcsReconciliationCsv } from '@/shared/settlement/tcs-csv.js';
import { issueCommissionInvoiceForPayout } from '@/shared/settlement/commission-invoice.js';
import type {
  GenerateGstReturnBody,
  IssueCommissionInvoiceBody,
  IssueCreditNoteBody,
  IssueInvoiceBody,
  RepairDocumentsBody,
} from './invoicing.validators.js';

export async function listGstReturns() {
  const files = await db.query.gstReturnFiles.findMany({
    orderBy: [desc(gstReturnFiles.period)],
  });

  return ok(
    await Promise.all(
      files.map(async (f) => ({
        id: f.id,
        period: f.period,
        kind: f.kind,
        generatedAt: f.generatedAt ? f.generatedAt.toISOString() : null,
        // A return is private: each listing hands out a fresh short-lived link.
        downloadUrl: f.status === 'ready' && f.fileKey ? await getSignedReadUrl(f.fileKey) : null,
        status: f.status,
      })),
    ),
  );
}

/** The bytes of one return for one month. ClosetX's own GSTR-1 holds the commission invoices it issues to sellers. */
async function buildReturn(kind: z.infer<typeof GenerateGstReturnBody>['kind'], period: string) {
  if (kind === 'gstr1') {
    const r = await buildGstr1ForPeriod({ scope: { kind: 'platform' }, period });
    const rowCount = r.b2b.length + r.b2cl.length + r.b2cs.length + r.cdnr.length + r.cdnur.length;
    return { buffer: Buffer.from(gstr1ToCsv(period, r), 'utf8'), rowCount };
  }
  return generateTcsReconciliationCsv({ period });
}

export async function generateGstReturn(input: { body: z.infer<typeof GenerateGstReturnBody> }) {
  const { kind, period } = input.body;
  if (!isStorageConfigured()) {
    throw new AppError(503, ErrorCode.InternalError, 'File storage is not configured, so a return cannot be stored');
  }
  // One row per (period, kind): generating again replaces the file.
  const [row] = await db
    .insert(gstReturnFiles)
    .values({ id: newId('gstr'), period, kind, status: 'generating' })
    .onConflictDoUpdate({ target: [gstReturnFiles.period, gstReturnFiles.kind], set: { status: 'generating' } })
    .returning({ id: gstReturnFiles.id });
  const id = row!.id;

  try {
    const generated = await buildReturn(kind, period);
    const up = await uploadObject(generated.buffer, {
      folder: 'gst-returns',
      publicId: `${kind}-${period}`,
      resourceType: 'raw',
      contentType: 'text/csv',
      visibility: 'private',
    });
    await db
      .update(gstReturnFiles)
      .set({ status: 'ready', fileKey: up.publicId, generatedAt: new Date() })
      .where(eq(gstReturnFiles.id, id));
    return ok({ id, status: 'ready', downloadUrl: await getSignedReadUrl(up.publicId), rowCount: generated.rowCount });
  } catch (err) {
    await db.update(gstReturnFiles).set({ status: 'failed' }).where(eq(gstReturnFiles.id, id));
    if (err instanceof AppError) throw err;
    throw new AppError(500, ErrorCode.InternalError, `Failed to generate GST return: ${(err as Error).message}`);
  }
}

/** ClosetX's own export pack: the commission invoices it files, so they reach each seller's GSTR-2B. */
export async function createPlatformExport(input: { auth: Auth; period: string }) {
  return ok(await createGstExport({ scope: { kind: 'platform' }, period: input.period, actor: input.auth }));
}

export async function listPlatformExports() {
  return ok(await listGstExports({ kind: 'platform' }));
}

/**
 * Manual issuance only produces what the system would have issued by itself, from the same stored facts, and is
 * idempotent: it fills a gap, it never edits. So the control is who did it: the audit row commits with the document.
 */
export async function issueCommissionInvoiceManual(input: {
  auth: Auth;
  body: z.infer<typeof IssueCommissionInvoiceBody>;
}) {
  const r = await db.transaction(async (tx) => {
    const issued = await issueCommissionInvoiceForPayout({ payoutId: input.body.payoutId, tx });
    if (!issued) throw new AppError(409, ErrorCode.InvalidState, 'This payout carries no commission to invoice');
    await recordAudit(
      { actor: input.auth, action: 'invoice.issue_manual', resourceKind: 'invoice', resourceId: issued.invoiceId, after: { kind: 'commission_invoice', payoutId: input.body.payoutId, alreadyExisted: issued.alreadyExisted } },
      { tx },
    );
    return issued;
  });
  return ok(r);
}

export async function issueInvoiceManual(input: { auth: Auth; body: z.infer<typeof IssueInvoiceBody> }) {
  const result = await db.transaction(async (tx) => {
    const issued = await issueInvoiceForOrder({
      orderId: input.body.orderId,
      kind: input.body.kind,
      ...(input.body.heldItemId ? { heldItemId: input.body.heldItemId } : {}),
      tx,
    });
    await recordAudit(
      { actor: input.auth, action: 'invoice.issue_manual', resourceKind: 'invoice', resourceId: issued.invoiceId, after: { kind: input.body.kind ?? 'tax_invoice', orderId: input.body.orderId, alreadyExisted: issued.alreadyExisted } },
      { tx },
    );
    return issued;
  });
  return ok(result);
}

export async function issueCreditNoteManual(input: {
  auth: Auth;
  body: z.infer<typeof IssueCreditNoteBody>;
}) {
  const result = await db.transaction(async (tx) => {
    const issued = await issueCreditNoteForRefund({ refundId: input.body.refundId, reason: input.body.reason, tx });
    if (!issued) throw new AppError(409, ErrorCode.InvalidState, 'This refund reverses no supply, so it has no credit note');
    await recordAudit(
      { actor: input.auth, action: 'credit_note.issue_manual', resourceKind: 'credit_note', resourceId: issued.creditNoteId, after: { refundId: input.body.refundId, alreadyExisted: issued.alreadyExisted } },
      { tx },
    );
    return issued;
  });
  return ok(result);
}

/**
 * Find and fix the tax documents that should exist and do not. It only issues what the system would have issued
 * by itself, from the same stored facts, so the control is who ran it: each repaired document has an audit row that
 * commits with it. A dry run (the default) reports exactly what a real run would do.
 */
export async function repairDocumentsManual(input: { auth: Auth; body: z.infer<typeof RepairDocumentsBody>; requestId?: string | undefined }) {
  const report = await repairDocuments(db, {
    dryRun: input.body.dryRun,
    onRepaired: (tx, done) =>
      recordAudit(
        {
          actor: input.auth,
          action: `invoice.repair_${done.step}`,
          resourceKind: 'invoice',
          resourceId: done.subjectId,
          after: done.detail,
          ...(input.requestId ? { requestId: input.requestId } : {}),
        },
        { tx },
      ),
  });
  return ok(report);
}
