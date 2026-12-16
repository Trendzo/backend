import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db/client.js';
import { bulkMockupJobs, productListings } from '@/db/schema/index.js';
import type { productChatSessions } from '@/db/schema/product-chat.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { isAllowed } from '@/shared/permissions.js';
import { enqueue as enqueueMockup } from '../bulk-mockups/bulk-mockups.controller.js';
import { EnqueueBody } from '../bulk-mockups/bulk-mockups.validators.js';

type Auth = AccessTokenPayload;
type Session = typeof productChatSessions.$inferSelect;

export const MockupBody = z.object({
  sourceImageUrl: z.string().url().optional(),
  mode: z.enum(['without_model', 'with_model']),
  modelGender: z.enum(['her', 'him']).optional(),
});

export const ACTIVE_JOB_STATUSES = ['queued', 'processing', 'ready'];
export const isActiveJob = (job: { status: string } | null | undefined) =>
  !!job && ACTIVE_JOB_STATUSES.includes(job.status);

export async function sessionMockupJob(session: Pick<Session, 'mockupJobId' | 'storeId'>) {
  if (!session.mockupJobId) return null;
  return db.query.bulkMockupJobs.findFirst({
    where: and(eq(bulkMockupJobs.id, session.mockupJobId), eq(bulkMockupJobs.storeId, session.storeId)),
  }).then((job) => job ?? null);
}

/** Queue a mockup job for the chat's draft, with every precondition checked and explained. */
export async function queueSessionMockup(input: {
  auth: Auth;
  session: Pick<Session, 'listingId' | 'storeId' | 'mockupJobId'>;
  body: z.infer<typeof MockupBody>;
  prompt?: string;
}) {
  if (!await isAllowed('retailer', input.auth.subRole ?? '', 'ai_catalog.generate')) {
    throw AppError.forbidden('Mockup generation is unavailable for your store role');
  }
  if (!input.session.listingId) throw AppError.validation('Add a product photo before generating mockups');
  const listing = await db.query.productListings.findFirst({
    where: and(eq(productListings.id, input.session.listingId), eq(productListings.storeId, input.session.storeId)),
  });
  if (!listing) throw AppError.notFound('Product draft not found');
  if (listing.status === 'active') {
    throw new AppError(409, ErrorCode.InvalidState, 'Move this product to draft before generating new mockups');
  }
  if (listing.galleryUrls.length >= 20) {
    throw AppError.validation('Remove a product photo before generating mockups; the gallery is full');
  }
  const previousJob = await sessionMockupJob(input.session);
  if (isActiveJob(previousJob)) {
    throw new AppError(409, ErrorCode.InvalidState,
      'A mockup set is already in progress or ready for review. Review or discard it before generating another.');
  }
  const source = input.body.sourceImageUrl ?? listing.galleryUrls[0];
  if (!source || !listing.galleryUrls.includes(source)) {
    throw AppError.validation('Choose a photo already attached to this product');
  }
  const modelGender = input.body.modelGender ??
    (listing.gender === 'her' || listing.gender === 'him' ? listing.gender : undefined);
  if (input.body.mode === 'with_model' && !modelGender) {
    throw AppError.validation('Choose a her or him model for these mockups');
  }
  const job = (await enqueueMockup({ auth: input.auth, body: EnqueueBody.parse({
    mode: input.body.mode, apparelImageUrls: [source], withCopy: false,
    ...(input.prompt && { prompt: input.prompt.slice(0, 800) }),
    ...(input.body.mode === 'with_model' && { modelGender }),
  }) })).data;
  if (!job) throw AppError.internal('Mockup job was not created');
  return job;
}
