import type { FastifyRequest } from 'fastify';
import { AppError } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { consumeGuestQuota } from '@/shared/guest/quota.js';
import { uploadObject } from '@/shared/storage/index.js';
import { assertListingMedia, assertNotTruncated, assertThemeMedia } from '@/shared/uploads/limits.js';
import { UploadQuery } from './uploads.validators.js';

/**
 * Single media-upload endpoint for the platform. Accepts one file in a multipart body,
 * stores it, and returns the public URL plus a bit of metadata. Any authenticated user
 * (admin / retailer / consumer) can call it; the uploaded asset's public URL is returned
 * for the caller to wire into whatever record they're building (product gallery, store
 * photo, support attachment, etc.).
 *
 * Takes `req` directly — multipart body access (`req.file()`) is Fastify-specific.
 */
export async function uploadMedia(req: FastifyRequest) {
  const parsedQuery = UploadQuery.safeParse(req.query);
  if (!parsedQuery.success) {
    throw AppError.validation('Bad query params', parsedQuery.error.format());
  }

  // Pull a single file from the multipart body. `@fastify/multipart` is registered
  // at app level with a 25 MB-per-file ceiling.
  const file = await req.file();
  if (!file) {
    throw AppError.validation(
      'No file in request — expected multipart/form-data with a `file` field',
    );
  }

  // The plugin truncates if the limit is hit; check after reading.
  const buffer = await file.toBuffer();
  assertNotTruncated(file.file.truncated);
  // A guest only needs product photos: images only, the listing size cap, and a lifetime
  // upload allowance. (Spent before the write so a burst cannot overshoot it.)
  if (req.guest) {
    assertListingMedia('listing-gallery', buffer.length, file.mimetype);
    await consumeGuestQuota(req.guest, 'upload');
  }
  assertListingMedia(parsedQuery.data.purpose, buffer.length, file.mimetype);
  assertThemeMedia(parsedQuery.data.purpose, buffer.length, file.mimetype, buffer);

  const folderSuffix = req.guest ? 'guest-uploads' : (parsedQuery.data.folder ?? 'uploads');
  const folder = `closetx/${folderSuffix.replace(/^\/+|\/+$/g, '')}`;

  const result = await uploadObject(buffer, {
    folder,
    contentType: file.mimetype,
    filename: file.filename,
    ...(parsedQuery.data.resourceType !== undefined && {
      resourceType: parsedQuery.data.resourceType,
    }),
  });

  return ok({
    url: result.url,
    publicId: result.publicId,
    width: result.width,
    height: result.height,
    format: result.format,
    bytes: result.bytes,
    resourceType: result.resourceType,
    mimetype: file.mimetype,
    filename: file.filename,
  });
}

/** Fixed destination and strict file signatures for applicants who verified their phone. */
export async function uploadOnboardingDocument(req: FastifyRequest) {
  const file = await req.file();
  if (!file) {
    throw AppError.validation('Choose a document photo to upload');
  }
  const buffer = await file.toBuffer();
  assertNotTruncated(file.file.truncated);
  if (buffer.length > 10 * 1024 * 1024) {
    throw AppError.validation('Document photos must be smaller than 10 MB');
  }

  const jpeg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const png = buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const webp = buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  const mimetype = jpeg ? 'image/jpeg' : png ? 'image/png' : webp ? 'image/webp' : null;
  if (!mimetype) {
    throw AppError.validation('Upload a JPEG, PNG, or WebP document photo');
  }

  const result = await uploadObject(buffer, {
    folder: 'closetx/onboarding',
    contentType: mimetype,
    filename: `document.${mimetype.split('/')[1]}`,
  });
  return ok({
    url: result.url,
    publicId: result.publicId,
    width: result.width,
    height: result.height,
    format: result.format,
    bytes: result.bytes,
    resourceType: result.resourceType,
    mimetype,
    filename: file.filename,
  });
}
