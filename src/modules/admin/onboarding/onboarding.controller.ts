import { asc, desc, eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import {
  applicationMessages,
  applicationVerificationChecks,
  bankAccounts,
  retailerAccounts,
  retailerApplications,
  retailerStores,
  retailerTermsAcceptances,
} from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { hashPassword } from '@/shared/auth/password.js';
import { newId } from '@/shared/ids.js';
import { recordAudit } from '@/shared/audit.js';
import { claimGuestWorkspace } from '@/shared/guest/claim.js';
import { notify } from '@/shared/notify.js';
import { serializeApplicationMessage } from '@/shared/onboarding/messages.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import type {
  ApproveBody,
  ClarificationBody,
  ListApplicationsQuery,
  MessageBody,
  RejectBody,
  UpdateStatusBody,
  VerificationCheckBody,
} from './onboarding.validators.js';

type Auth = AccessTokenPayload;

function shapeApplicationSummary(
  r: {
    id: string;
    legalName: string;
    ownerEmail: string;
    ownerPhone: string;
    gstin: string;
    pan: string | null;
    addressLine: string;
    pincode: string;
    stateCode: string;
    submittedAt: Date;
    status: string;
    documents: Array<{ id: string }>;
    checks: Array<{ kind: string; status: string }>;
    messages: Array<{ id: string; authorKind: string }>;
  },
) {
  const pennyCheck = r.checks.filter((c) => c.kind === 'bank_penny_drop').pop();
  const gstinCheck = r.checks.filter((c) => c.kind === 'gstin').pop();
  return {
    id: r.id,
    legalName: r.legalName,
    email: r.ownerEmail,
    phone: r.ownerPhone,
    gstin: r.gstin,
    pan: r.pan ?? null,
    addressLine: r.addressLine,
    pincode: r.pincode,
    stateCode: r.stateCode,
    submittedAt: r.submittedAt.toISOString(),
    status: r.status,
    documentsCount: r.documents.length,
    clarificationCount: r.messages.filter((m) => m.authorKind === 'admin').length,
    pennyDropResult: !pennyCheck
      ? 'not_attempted'
      : pennyCheck.status === 'verified'
        ? 'matched'
        : pennyCheck.status === 'failed'
          ? 'failed'
          : 'not_attempted',
    gstinVerification: !gstinCheck
      ? 'not_attempted'
      : gstinCheck.status === 'verified'
        ? 'valid'
        : gstinCheck.status === 'failed'
          ? 'invalid'
          : 'not_attempted',
  };
}

export async function listApplications(input: {
  query: z.infer<typeof ListApplicationsQuery>;
}) {
  const { status, limit } = input.query;
  const rows = await db.query.retailerApplications.findMany({
    where: status ? eq(retailerApplications.status, status) : undefined,
    orderBy: desc(retailerApplications.submittedAt),
    limit,
    with: {
      documents: { columns: { id: true } },
      checks: { columns: { kind: true, status: true } },
      messages: { columns: { id: true, authorKind: true } },
    },
  });
  return ok(rows.map(shapeApplicationSummary));
}

export async function getApplication(id: string) {
  const r = await db.query.retailerApplications.findFirst({
    where: eq(retailerApplications.id, id),
    with: {
      documents: true,
      checks: true,
      messages: { orderBy: asc(applicationMessages.at) },
    },
  });
  if (!r) throw new AppError(404, ErrorCode.NotFound, 'Application not found');

  const summary = shapeApplicationSummary(r);
  return ok({
    ...summary,
    documents: r.documents,
    messages: r.messages.map(serializeApplicationMessage),
  });
}

export async function updateApplicationStatus(input: {
  id: string;
  auth: Auth;
  body: z.infer<typeof UpdateStatusBody>;
  requestId: string;
}) {
  const { id, auth, body, requestId } = input;
  const application = await db.query.retailerApplications.findFirst({
    where: eq(retailerApplications.id, id),
  });
  if (!application) throw new AppError(404, ErrorCode.NotFound, 'Application not found');
  const before = { status: application.status };
  const [updated] = await db
    .update(retailerApplications)
    .set({ status: body.status })
    .where(eq(retailerApplications.id, application.id))
    .returning();
  await recordAudit({
    actor: auth,
    action: `application.${body.status}`,
    resourceKind: 'retailer_application',
    resourceId: application.id,
    before,
    after: { status: body.status },
    note: body.reason ?? null,
    requestId,
  });
  return ok(updated);
}

export async function approveApplication(input: {
  id: string;
  auth: Auth;
  body: z.infer<typeof ApproveBody>;
  requestId: string;
  log: FastifyBaseLogger;
}) {
  const { id, auth, body, requestId, log } = input;
  log.info({ applicationId: id }, 'approve: starting');
  const application = await db.query.retailerApplications.findFirst({
    where: eq(retailerApplications.id, id),
  });
  if (!application) throw new AppError(404, ErrorCode.NotFound, 'Application not found');
  log.info(
    { status: application.status, hasPasswordHash: !!application.passwordHash },
    'approve: application found',
  );
  if (application.status === 'approved') {
    throw new AppError(409, ErrorCode.InvalidState, 'Application already approved');
  }
  // Approving a rejected application is intentionally allowed — admin may override
  // their own prior rejection without forcing the applicant to resubmit.

  // Block provisioning if an account already exists with the applicant's email or phone.
  const emailCollision = await db.query.retailerAccounts.findFirst({
    where: eq(retailerAccounts.email, application.ownerEmail),
    columns: { id: true },
  });
  if (emailCollision) {
    throw new AppError(
      409,
      ErrorCode.EmailAlreadyTaken,
      'A retailer account with this email already exists — approval would create a duplicate.',
    );
  }
  const phoneCollision = await db.query.retailerAccounts.findFirst({
    where: eq(retailerAccounts.phone, application.ownerPhone),
    columns: { id: true },
  });
  if (phoneCollision) {
    throw new AppError(
      409,
      ErrorCode.EmailAlreadyTaken,
      'A retailer account with this phone already exists — approval would create a duplicate.',
    );
  }

  const retailerId = newId('ret');
  const storeId = newId('str');

  // Use applicant-set password if present; otherwise require tempPassword from admin.
  const passwordHash = application.passwordHash
    ? application.passwordHash
    : body.tempPassword
      ? await hashPassword(body.tempPassword)
      : (() => {
          throw new AppError(
            400,
            ErrorCode.ValidationError,
            'tempPassword required: applicant did not set a password during signup',
          );
        })();

  log.info({ storeId, retailerId }, 'approve: inserting retailerStores');
  await db.insert(retailerStores).values({
    id: storeId,
    legalEntityId: retailerId,
    legalName: application.storeName ?? application.legalName,
    gstin: application.gstin,
    pan: application.pan ?? null,
    address: application.addressLine,
    stateCode: application.stateCode,
    lat: application.lat ? parseFloat(application.lat) : 0,
    lng: application.lng ? parseFloat(application.lng) : 0,
    openingHours:
      (application.hours as Record<string, { open: string; close: string }[]>) ?? null,
    status: 'onboarding',
    platformFeeBp: body.platformFeeBp,
    // Store's own contact — use the application's dedicated store contact if given,
    // else fall back to the owner phone so the store carries an independent copy.
    contactPhone: application.contactPhone ?? application.ownerPhone,
    ...(application.managerName ? { managerName: application.managerName } : {}),
  });
  log.info('approve: retailerStores inserted');

  if (
    application.bankAccountNumber &&
    application.bankIfsc &&
    application.bankLegalName
  ) {
    log.info('approve: inserting bankAccounts');
    await db.insert(bankAccounts).values({
      id: newId('bnk'),
      storeId,
      accountNumber: application.bankAccountNumber,
      ifsc: application.bankIfsc,
      legalName: application.bankLegalName,
      isDefault: true,
    });
    log.info('approve: bankAccounts inserted');
  }

  log.info({ retailerId, email: application.ownerEmail }, 'approve: inserting retailerAccounts');
  await db.insert(retailerAccounts).values({
    id: retailerId,
    email: application.ownerEmail,
    passwordHash,
    legalName: application.legalName,
    phone: application.ownerPhone,
    gstin: application.gstin,
    storeId,
    subRole: 'owner',
    status: 'active',
  });
  log.info('approve: retailerAccounts inserted');

  // Seed the legal acceptances the applicant gave ON THE SIGNUP FORM (now that a
  // store exists to key them on). Version-pinned: if a newer T&C/privacy version
  // shipped since they applied, the post-login gate still re-prompts — correctly.
  const signupConsents = [
    { kind: 'terms' as const, version: application.consentTermsVersion },
    { kind: 'privacy' as const, version: application.consentPrivacyVersion },
  ].filter((c): c is { kind: 'terms' | 'privacy'; version: string } => Boolean(c.version));
  if (application.legalConsentAt && signupConsents.length > 0) {
    await db
      .insert(retailerTermsAcceptances)
      .values(
        signupConsents.map((c) => ({
          id: newId('term'),
          storeId,
          acceptedByAccountId: retailerId,
          docKind: c.kind,
          termsVersion: c.version,
          decision: 'accepted',
          acceptedAt: application.legalConsentAt!,
          userAgent: 'application-signup',
        })),
      )
      .onConflictDoNothing();
    log.info('approve: signup legal consents seeded');
  }

  await db
    .update(retailerApplications)
    .set({
      status: 'approved',
      decidedAt: new Date(),
      decidedByAccountId: auth.sub,
      decisionReason: body.note ?? null,
      provisionedRetailerAccountId: retailerId,
    })
    .where(eq(retailerApplications.id, application.id));

  log.info('approve: application status updated');

  // Hand the applicant's guest drafts to their new store. Best effort: a busy chat or any
  // other failure must never block approval - the app retries the claim at first login.
  if (application.guestSessionId) {
    try {
      const claim = await db.transaction((tx) =>
        claimGuestWorkspace(tx, {
          guestSessionId: application.guestSessionId!,
          target: { accountId: retailerId, storeId },
          via: 'application',
        }),
      );
      log.info({ ...claim }, 'approve: guest workspace claimed');
    } catch (err) {
      log.warn({ err }, 'approve: guest workspace claim deferred');
    }
  }
  await recordAudit({
    actor: auth,
    action: 'application.approve',
    resourceKind: 'retailer_application',
    resourceId: application.id,
    after: { provisionedRetailerId: retailerId, provisionedStoreId: storeId },
    note: body.note ?? null,
    requestId,
  });

  await notify({
    recipientKind: 'retailer',
    recipientId: retailerId,
    kind: 'kyc',
    title: 'Application approved — welcome to ClosetX!',
    body: 'Your retailer account is ready. Complete your store profile to go live.',
    deepLink: '/retailer/dashboard',
    payload: { storeId },
  });

  return ok({
    retailerId,
    storeId,
    message: 'Application approved; retailer account and store provisioned',
  });
}

export async function rejectApplication(input: {
  id: string;
  auth: Auth;
  body: z.infer<typeof RejectBody>;
  requestId: string;
}) {
  const { id, auth, body, requestId } = input;
  const application = await db.query.retailerApplications.findFirst({
    where: eq(retailerApplications.id, id),
  });
  if (!application) throw new AppError(404, ErrorCode.NotFound, 'Application not found');
  if (application.status === 'approved') {
    throw new AppError(409, ErrorCode.InvalidState, 'Cannot reject an approved application');
  }
  // Dedupe doc-kinds defensively in case the client sends duplicates.
  const mustReupload = Array.from(new Set(body.mustReuploadDocKinds ?? []));
  const [updated] = await db
    .update(retailerApplications)
    .set({
      status: 'rejected',
      decidedAt: new Date(),
      decidedByAccountId: auth.sub,
      decisionReason: body.reason,
      mustReuploadDocKinds: mustReupload,
    })
    .where(eq(retailerApplications.id, application.id))
    .returning();
  await recordAudit({
    actor: auth,
    action: 'application.reject',
    resourceKind: 'retailer_application',
    resourceId: application.id,
    after: { reason: body.reason, mustReuploadDocKinds: mustReupload },
    requestId,
  });
  return ok(updated);
}

export async function postMessage(input: {
  id: string;
  auth: Auth;
  body: z.infer<typeof MessageBody>;
}) {
  const { id, auth, body } = input;
  const application = await db.query.retailerApplications.findFirst({
    where: eq(retailerApplications.id, id),
  });
  if (!application) throw new AppError(404, ErrorCode.NotFound, 'Application not found');
  const newMessageId = newId('amsg');
  await db.insert(applicationMessages).values({
    id: newMessageId,
    applicationId: application.id,
    authorKind: 'admin',
    authorAccountId: auth.sub,
    body: body.body,
    attachmentUrls: body.attachmentUrls ?? null,
    fieldKey: body.fieldKey ?? null,
  });
  return ok({ id: newMessageId });
}

/**
 * Request clarification in one call: post the admin's question (tagged to a field),
 * flip the application to docs_requested, and record any doc kinds the applicant must
 * (re)upload — so the retailer app can render structured upload slots and the thread.
 */
export async function requestClarification(input: {
  id: string;
  auth: Auth;
  body: z.infer<typeof ClarificationBody>;
  requestId: string;
}) {
  const { id, auth, body, requestId } = input;
  const application = await db.query.retailerApplications.findFirst({
    where: eq(retailerApplications.id, id),
  });
  if (!application) throw new AppError(404, ErrorCode.NotFound, 'Application not found');
  if (application.status === 'approved') {
    throw new AppError(409, ErrorCode.InvalidState, 'Cannot request clarification on an approved application');
  }

  const messageId = newId('amsg');
  await db.transaction(async (tx) => {
    await tx.insert(applicationMessages).values({
      id: messageId,
      applicationId: application.id,
      authorKind: 'admin',
      authorAccountId: auth.sub,
      body: body.question,
      attachmentUrls: body.attachmentUrls ?? null,
      fieldKey: body.fieldKey ?? null,
    });
    await tx
      .update(retailerApplications)
      .set({
        status: 'docs_requested',
        ...(body.requestedDocKinds !== undefined && {
          mustReuploadDocKinds: Array.from(new Set(body.requestedDocKinds)),
        }),
      })
      .where(eq(retailerApplications.id, application.id));
  });

  await recordAudit({
    actor: auth,
    action: 'application.docs_requested',
    resourceKind: 'retailer_application',
    resourceId: application.id,
    after: { fieldKey: body.fieldKey ?? null, requestedDocKinds: body.requestedDocKinds ?? [] },
    requestId,
  });

  // Best-effort: if the applicant already has a provisioned account, ping it.
  if (application.provisionedRetailerAccountId) {
    await notify({
      recipientKind: 'retailer',
      recipientId: application.provisionedRetailerAccountId,
      kind: 'system',
      title: 'Clarification requested',
      body: 'ClosetX asked for more information on your application. Open the app to respond.',
      deepLink: '/retailer/application/status',
    }).catch(() => undefined);
  }

  return ok({ messageId, status: 'docs_requested' });
}

export async function recordVerificationCheck(input: {
  id: string;
  body: z.infer<typeof VerificationCheckBody>;
}) {
  const { id, body } = input;
  const application = await db.query.retailerApplications.findFirst({
    where: eq(retailerApplications.id, id),
  });
  if (!application) throw new AppError(404, ErrorCode.NotFound, 'Application not found');
  const checkId = newId('vchk');
  const now = new Date();
  await db.insert(applicationVerificationChecks).values({
    id: checkId,
    applicationId: application.id,
    kind: body.kind,
    status: body.status,
    rawResponse: body.rawResponse ?? null,
    errorCode: body.errorCode ?? null,
    finishedAt: ['verified', 'failed'].includes(body.status) ? now : null,
  });
  return ok({ id: checkId, kind: body.kind, status: body.status });
}
