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
import { isStorageConfigured, uploadObject } from '@/shared/storage/index.js';
import {
  issueCreditNoteForRefund,
  issueInvoiceForOrder,
} from '@/shared/invoicing/issuance.js';
import { generateGstr1B2cCsv } from '@/shared/invoicing/gst-csv.js';
import { generateTcsReconciliationCsv } from '@/shared/settlement/tcs-csv.js';
import { issueCommissionInvoiceForPayout } from '@/shared/settlement/commission-invoice.js';
import type {
  GenerateGstReturnBody,
  IssueCommissionInvoiceBody,
  IssueCreditNoteBody,
  IssueInvoiceBody,
} from './invoicing.validators.js';

export async function listGstReturns() {
  const files = await db.query.gstReturnFiles.findMany({
    orderBy: [desc(gstReturnFiles.period)],
  });

  return ok(
    files.map((f) => ({
      id: f.id,
      period: f.period,
      kind: f.kind,
      generatedAt: f.generatedAt ? f.generatedAt.toISOString() : null,
      downloadUrl: f.downloadUrl,
      status: f.status,
    })),
  );
}

export async function generateGstReturn(input: {
  body: z.infer<typeof GenerateGstReturnBody>;
}) {
  const { body } = input;
  if (body.kind === 'gstr3b') {
    throw new AppError(
      501,
      ErrorCode.InternalError,
      `GST return kind '${body.kind}' not implemented yet`,
    );
  }
  const id = newId('gstr');
  await db
    .insert(gstReturnFiles)
    .values({
      id,
      period: body.period,
      kind: body.kind,
      status: 'generating',
    })
    .onConflictDoNothing();

  try {
    const generated =
      body.kind === 'gstr1'
        ? await generateGstr1B2cCsv({ period: body.period })
        : await generateTcsReconciliationCsv({ period: body.period });
    let downloadUrl: string | null = null;
    if (isStorageConfigured()) {
      const up = await uploadObject(generated.buffer, {
        folder: 'closetx/gst-returns',
        resourceType: 'raw',
        contentType: 'text/csv',
        publicId: `${body.kind}-${body.period}-${id.slice(-8)}`,
      });
      downloadUrl = up.url;
    }
    await db
      .update(gstReturnFiles)
      .set({ status: 'ready', downloadUrl, generatedAt: new Date() })
      .where(eq(gstReturnFiles.id, id));
    return ok({ id, status: 'ready', downloadUrl, rowCount: generated.rowCount });
  } catch (err) {
    await db
      .update(gstReturnFiles)
      .set({ status: 'failed' })
      .where(eq(gstReturnFiles.id, id));
    throw new AppError(
      500,
      ErrorCode.InternalError,
      `Failed to generate GST return: ${(err as Error).message}`,
    );
  }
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
