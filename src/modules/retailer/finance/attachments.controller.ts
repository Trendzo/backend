import { and, eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { db } from '@/db/client.js';
import { financeAttachments } from '@/db/schema/index.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { storeIdOf } from '@/shared/retailer/store-scope.js';
import { getSignedReadUrl, uploadObject } from '@/shared/storage/index.js';
import { assertKycDocumentMedia, assertNotTruncated } from '@/shared/uploads/limits.js';

/** A photo or PDF of a bill or receipt, stored privately and identified by its contents. */
export async function uploadAttachment(input: { auth: AccessTokenPayload; req: FastifyRequest }) {
  const storeId = await storeIdOf(input.auth.sub);
  const file = await input.req.file();
  if (!file) throw AppError.validation('No file in request: send multipart/form-data with a `file` field');
  const buffer = await file.toBuffer();
  assertNotTruncated(file.file.truncated);
  const contentType = assertKycDocumentMedia(buffer);
  const id = newId(IdPrefix.FinanceAttachment);
  const stored = await uploadObject(buffer, {
    folder: `finance-attachments/${storeId}`,
    publicId: id,
    contentType,
    resourceType: contentType === 'application/pdf' ? 'raw' : 'image',
    visibility: 'private',
  });
  await db.insert(financeAttachments).values({
    id,
    storeId,
    key: stored.publicId,
    contentType,
    bytes: buffer.length,
    uploadedBy: input.auth.sub,
  });
  return ok({ id, contentType, bytes: buffer.length });
}

export async function attachmentLink(input: { auth: AccessTokenPayload; id: string }) {
  const storeId = await storeIdOf(input.auth.sub);
  const row = await db.query.financeAttachments.findFirst({
    where: and(eq(financeAttachments.id, input.id), eq(financeAttachments.storeId, storeId)),
  });
  if (!row) throw new AppError(404, ErrorCode.NotFound, 'Attachment not found');
  return ok({ url: await getSignedReadUrl(row.key), contentType: row.contentType });
}
