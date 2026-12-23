/**
 * The reviewer's outcomes for a verification cycle: approve, send back for changes, decline.
 * Each is ONE transaction and notifies the store afterwards; the admin portal, the admin API
 * and auto-approval all go through here, so no path can approve without the same checks.
 */
import { and, eq, ne } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import {
  bankAccounts,
  kycDocuments,
  kycReverifications,
  retailerAccounts,
  retailerStores,
} from '@/db/schema/index.js';
import { recordAudit, type AuditParams } from '@/shared/audit.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { notifyStoreAccounts } from '@/shared/notify-store.js';
import { kycDocLabel } from './doc-kinds.js';
import { loadCycle, openInitialCycle, type CycleWithDocs } from './cycles.js';
import { resumeStoreAfterKyc } from './enforcement.js';
import { isVerificationField, missingFields, type VerificationDetails } from './fields.js';
import { loadRequirements } from './requirements.js';
import { allRequiredVerified, isDecidableCycle } from './state.js';

type Database = typeof Db;
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
export type DecisionContext = { actor: AuditParams['actor']; requestId?: string | null };

export const SYSTEM_ACTOR = { kind: 'system', sub: 'system' } as unknown as AuditParams['actor'];

/**
 * Write verified details onto the store (and its owner account and bank account). Used on
 * approval and by admin provisioning, so there is one definition of where each field lands.
 * `verify: true` stamps `verified_at`, the switch that lets the store sell.
 */
export async function applyVerificationDetails(
  tx: Tx,
  storeId: string,
  details: VerificationDetails,
  opts: { verify: boolean },
): Promise<void> {
  const owner = await tx.query.retailerAccounts.findFirst({
    where: and(eq(retailerAccounts.storeId, storeId), eq(retailerAccounts.subRole, 'owner')),
    columns: { id: true },
  });
  if (details.email && owner) {
    const taken = await tx.query.retailerAccounts.findFirst({
      where: and(eq(retailerAccounts.email, details.email), ne(retailerAccounts.id, owner.id)),
      columns: { id: true },
    });
    if (taken) throw new AppError(409, ErrorCode.EmailAlreadyTaken, 'That email is already used by another account');
  }
  if (owner && (details.owner_name || details.email)) {
    await tx
      .update(retailerAccounts)
      .set({
        ...(details.owner_name ? { legalName: details.owner_name } : {}),
        ...(details.email ? { email: details.email } : {}),
      })
      .where(eq(retailerAccounts.id, owner.id));
  }

  const store = await tx.query.retailerStores.findFirst({
    where: eq(retailerStores.id, storeId),
    columns: { verifiedAt: true },
  });
  const a = details.address;
  await tx
    .update(retailerStores)
    .set({
      ...(details.registered_name ? { registeredName: details.registered_name } : {}),
      ...(details.gstin ? { gstin: details.gstin } : {}),
      ...(details.pan ? { pan: details.pan } : {}),
      ...(a ? { address: a.line, pincode: a.pincode, stateCode: a.stateCode, lat: a.lat, lng: a.lng } : {}),
      ...(opts.verify && !store?.verifiedAt ? { verifiedAt: new Date() } : {}),
    })
    .where(eq(retailerStores.id, storeId));

  if (details.bank) {
    const bank = { accountNumber: details.bank.accountNumber, ifsc: details.bank.ifsc, legalName: details.bank.accountHolder };
    const existing = await tx.query.bankAccounts.findFirst({
      where: and(eq(bankAccounts.storeId, storeId), eq(bankAccounts.isDefault, true)),
      columns: { id: true },
    });
    if (existing) await tx.update(bankAccounts).set({ ...bank, verifiedAt: null }).where(eq(bankAccounts.id, existing.id));
    else await tx.insert(bankAccounts).values({ id: newId(IdPrefix.BankAccount), storeId, isDefault: true, ...bank });
  }
}

async function loadDecidable(tx: Tx, cycleId: string): Promise<CycleWithDocs> {
  const cycle = await loadCycle(tx, cycleId);
  if (!isDecidableCycle(cycle.status)) {
    throw new AppError(
      409,
      ErrorCode.InvalidState,
      ['approved', 'rejected'].includes(cycle.status)
        ? 'This verification has already been decided'
        : 'This verification has not been submitted for review yet',
    );
  }
  return cycle;
}

const DEEP_LINK = '/retailer/verification';

/**
 * Approve. `auto` (the "approve when complete" setting) marks the uploaded documents verified
 * itself; a human approval needs every required document verified by the reviewer first.
 */
export async function approveCycle(
  database: Database,
  cycleId: string,
  ctx: DecisionContext & { reason?: string | null; auto?: boolean },
) {
  const req = await loadRequirements();
  const result = await database.transaction(async (tx) => {
    const cycle = await loadDecidable(tx, cycleId);
    if (ctx.auto) {
      await tx
        .update(kycDocuments)
        .set({ status: 'verified', reviewedAt: new Date(), reviewerNote: null })
        .where(and(eq(kycDocuments.reverificationId, cycle.id), eq(kycDocuments.status, 'pending_review')));
    }
    const docs = ctx.auto
      ? cycle.documents.map((d) => (d.status === 'pending_review' ? { ...d, status: 'verified' } : d))
      : cycle.documents;
    if (!allRequiredVerified(docs, req.requiredDocs)) {
      throw AppError.validation('Verify every required document before approving');
    }
    if (cycle.kind === 'initial') {
      const gap = missingFields(cycle.details, req.fields);
      if (gap.length) throw AppError.validation(`These details are missing or invalid: ${gap.join(', ')}`);
      if (Object.values(cycle.fieldReviews).some((r) => r.status === 'needs_change')) {
        throw AppError.validation('Clear the flagged details before approving');
      }
      await applyVerificationDetails(tx, cycle.storeId, cycle.details as VerificationDetails, { verify: true });
    }
    const now = new Date();
    await tx
      .update(kycReverifications)
      .set({
        status: 'approved',
        decidedAt: now,
        decidedByAccountId: ctx.actor.sub ?? null,
        decisionReason: ctx.reason ?? null,
        lastVerifiedAt: now,
      })
      .where(eq(kycReverifications.id, cycle.id));
    await recordAudit(
      {
        actor: ctx.actor,
        action: 'kyc.approved',
        resourceKind: 'kyc_reverification',
        resourceId: cycle.id,
        after: { status: 'approved', kind: cycle.kind, auto: ctx.auto ?? false },
        requestId: ctx.requestId ?? null,
      },
      { tx },
    );
    return cycle;
  });

  // An approved renewal lifts a KYC auto-pause (and only that). Best-effort but LOUD: the
  // retailer cannot self-resume a kyc_overdue pause and would otherwise be stuck silently.
  if (result.kind === 'renewal') {
    await resumeStoreAfterKyc(database, result.storeId).catch((err: unknown) => {
      console.error(`[kyc] approved cycle ${result.id} but auto-resume of store ${result.storeId} FAILED: ${(err as Error).message}`);
    });
  }
  await notifyStoreAccounts({
    storeId: result.storeId,
    kind: 'kyc',
    title: result.kind === 'initial' ? 'Your store is verified' : 'KYC approved',
    body:
      result.kind === 'initial'
        ? 'You can now publish products and start selling.'
        : 'Your KYC re-verification was approved. Nothing further is needed.',
    deepLink: DEEP_LINK,
  }).catch(() => undefined);
  return loadCycle(database, cycleId);
}

/** Send back for corrections: only the flagged fields / rejected documents become editable. */
export async function requestChanges(
  database: Database,
  cycleId: string,
  ctx: DecisionContext & {
    reason?: string | null;
    fieldReviews?: Record<string, { status: 'ok' | 'needs_change'; note?: string | undefined }>;
  },
) {
  const cycle = await database.transaction(async (tx) => {
    const c = await loadDecidable(tx, cycleId);
    const incoming = ctx.fieldReviews ?? {};
    for (const key of Object.keys(incoming)) {
      if (!isVerificationField(key)) throw AppError.validation(`Unknown field: ${key}`);
    }
    if (c.kind === 'renewal' && Object.keys(incoming).length) {
      throw AppError.validation('Renewals only re-check documents');
    }
    const fieldReviews = { ...c.fieldReviews, ...incoming };
    const flagged =
      Object.values(fieldReviews).some((r) => r.status === 'needs_change') ||
      c.documents.some((d) => d.status === 'rejected');
    if (!flagged) {
      throw AppError.validation('Flag at least one detail or reject a document so the retailer knows what to fix');
    }
    await tx
      .update(kycReverifications)
      .set({
        status: 'changes_requested',
        fieldReviews,
        decidedByAccountId: ctx.actor.sub ?? null,
        decisionReason: ctx.reason ?? null,
      })
      .where(eq(kycReverifications.id, c.id));
    await recordAudit(
      {
        actor: ctx.actor,
        action: 'kyc.changes_requested',
        resourceKind: 'kyc_reverification',
        resourceId: c.id,
        after: { status: 'changes_requested', reason: ctx.reason ?? null },
        requestId: ctx.requestId ?? null,
      },
      { tx },
    );
    return c;
  });
  const rejected = cycle.documents.filter((d) => d.status === 'rejected').map((d) => kycDocLabel(d.kind));
  await notifyStoreAccounts({
    storeId: cycle.storeId,
    kind: 'kyc',
    title: 'Your verification needs changes',
    body: `${rejected.length ? `Replace: ${rejected.join(', ')}. ` : ''}${ctx.reason ?? 'Open the app to see what to fix.'}`,
    deepLink: DEEP_LINK,
  }).catch(() => undefined);
  return loadCycle(database, cycleId);
}

/** Decline an initial verification. The retailer can start again; their details carry over. */
export async function rejectCycle(
  database: Database,
  cycleId: string,
  ctx: DecisionContext & { reason: string },
) {
  const cycle = await database.transaction(async (tx) => {
    const c = await loadDecidable(tx, cycleId);
    if (c.kind !== 'initial') {
      throw AppError.validation('A renewal cannot be declined. Send it back for changes, or suspend the store.');
    }
    await tx
      .update(kycReverifications)
      .set({ status: 'rejected', decidedAt: new Date(), decidedByAccountId: ctx.actor.sub ?? null, decisionReason: ctx.reason })
      .where(eq(kycReverifications.id, c.id));
    await openInitialCycle(tx, c.storeId, c.details);
    await recordAudit(
      {
        actor: ctx.actor,
        action: 'kyc.rejected',
        resourceKind: 'kyc_reverification',
        resourceId: c.id,
        after: { status: 'rejected', reason: ctx.reason },
        requestId: ctx.requestId ?? null,
      },
      { tx },
    );
    return c;
  });
  await notifyStoreAccounts({
    storeId: cycle.storeId,
    kind: 'kyc',
    title: 'Your verification was not approved',
    body: `${ctx.reason} You can correct your details and submit again.`,
    deepLink: DEEP_LINK,
  }).catch(() => undefined);
  return loadCycle(database, cycleId);
}
