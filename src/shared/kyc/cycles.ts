/**
 * Verification cycles: opening, editing and submitting. The admin's decisions live in
 * decide.ts. Both retailer surfaces (app + web) and the admin "edit on behalf" path use these.
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { kycReverifications } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { notifyAllAdmins } from '@/shared/notify-admins.js';
import { assertDocumentEditable, upsertKycDocument } from './upload.js';
import { isVerificationField, missingFields, type VerificationField } from './fields.js';
import { loadRenewalTiming, type Requirements } from './requirements.js';
import { isFieldEditable, OPEN_CYCLE_STATUSES } from './state.js';

type Database = typeof Db;
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
type Executor = Database | Tx;

const WITH_DOCS = { documents: true } as const;

export async function loadCycle(ex: Executor, id: string) {
  const cycle = await ex.query.kycReverifications.findFirst({
    where: eq(kycReverifications.id, id),
    with: WITH_DOCS,
  });
  if (!cycle) throw new AppError(404, ErrorCode.NotFound, 'Verification not found');
  return cycle;
}
export type CycleWithDocs = Awaited<ReturnType<typeof loadCycle>>;

/** The newest cycle of a store that has not reached a final decision. */
export async function findOpenCycle(ex: Executor, storeId: string, kind?: 'initial' | 'renewal') {
  return ex.query.kycReverifications.findFirst({
    where: and(
      eq(kycReverifications.storeId, storeId),
      inArray(kycReverifications.status, [...OPEN_CYCLE_STATUSES]),
      ...(kind ? [eq(kycReverifications.kind, kind)] : []),
    ),
    orderBy: desc(kycReverifications.createdAt),
    with: WITH_DOCS,
  });
}

/** The newest cycle of any status, for "what happened last time". */
export async function findLatestCycle(ex: Executor, storeId: string, kind?: 'initial' | 'renewal') {
  return ex.query.kycReverifications.findFirst({
    where: and(eq(kycReverifications.storeId, storeId), ...(kind ? [eq(kycReverifications.kind, kind)] : [])),
    orderBy: desc(kycReverifications.createdAt),
    with: WITH_DOCS,
  });
}

/** The most recent cycle that reached a final decision (approved or declined), for "what happened last time". */
export async function findLastDecided(ex: Executor, storeId: string) {
  return ex.query.kycReverifications.findFirst({
    where: and(eq(kycReverifications.storeId, storeId), inArray(kycReverifications.status, ['approved', 'rejected'])),
    orderBy: desc(kycReverifications.decidedAt),
  });
}

/** Serialise cycle creation per store (the cycle tables have no uniqueness of their own). */
const lockStore = (tx: Tx, storeId: string) =>
  tx.execute(sql`SELECT id FROM retailer_stores WHERE id = ${storeId} FOR UPDATE`);

/** Start an initial verification (a draft the retailer fills in). `seed` carries details over after a decline. */
export async function openInitialCycle(tx: Tx, storeId: string, seed: Record<string, unknown> = {}) {
  await lockStore(tx, storeId);
  const existing = await findOpenCycle(tx, storeId, 'initial');
  if (existing) return existing;
  const id = newId(IdPrefix.KycReverification);
  await tx.insert(kycReverifications).values({ id, storeId, kind: 'initial', status: 'pending', details: seed });
  return loadCycle(tx, id);
}

/**
 * The draft the retailer is working in. A verified store has none (nothing to verify);
 * an unverified one always has exactly one open initial cycle (created here if missing).
 */
export async function ensureInitialCycle(tx: Tx, storeId: string) {
  const store = await tx.query.retailerStores.findFirst({
    where: (s, { eq: e }) => e(s.id, storeId),
    columns: { verifiedAt: true },
  });
  if (!store) throw new AppError(404, ErrorCode.NotFound, 'Store not found');
  if (store.verifiedAt) {
    throw new AppError(409, ErrorCode.InvalidState, 'Your store is already verified.');
  }
  return openInitialCycle(tx, storeId);
}

/** The cycle a retailer works in: the draft initial verification, or a live renewal for a verified store. */
export async function currentCycleFor(tx: Tx, store: { id: string; verifiedAt: Date | null }) {
  if (!store.verifiedAt) return openInitialCycle(tx, store.id);
  const renewal = await findOpenCycle(tx, store.id, 'renewal');
  if (!renewal) throw new AppError(409, ErrorCode.InvalidState, 'Nothing to verify right now.');
  return renewal;
}

/**
 * Open a renewal (periodic re-check of the documents) for a VERIFIED store. A live renewal is
 * handed back to the retailer with an extended deadline, never duplicated.
 */
export async function openRenewalCycle(
  database: Database,
  storeId: string,
  override?: { dueDays?: number | undefined; graceDays?: number | undefined },
): Promise<string> {
  const timing = await loadRenewalTiming();
  const dueAt = new Date(Date.now() + (override?.dueDays ?? timing.dueDays) * 86_400_000);
  const graceEndsAt = new Date(dueAt.getTime() + (override?.graceDays ?? timing.graceDays) * 86_400_000);

  return database.transaction(async (tx) => {
    await lockStore(tx, storeId);
    const latest = await findLatestCycle(tx, storeId, 'renewal');
    const live = await findOpenCycle(tx, storeId, 'renewal');
    if (live) {
      await tx
        .update(kycReverifications)
        .set({ status: 'pending', dueAt, gracePeriodEndsAt: graceEndsAt })
        .where(eq(kycReverifications.id, live.id));
      return live.id;
    }
    const id = newId(IdPrefix.KycReverification);
    await tx.insert(kycReverifications).values({
      id,
      storeId,
      kind: 'renewal',
      status: 'pending',
      dueAt,
      gracePeriodEndsAt: graceEndsAt,
      lastVerifiedAt: latest?.lastVerifiedAt ?? latest?.decidedAt ?? null,
    });
    return id;
  });
}

// ------------------------------------------------------------------ editing

/**
 * Save part of the details. Each present field must be valid and currently editable (anything
 * in a draft, only flagged fields after a review). A corrected field's old review is cleared,
 * so the reviewer decides on it afresh.
 */
export async function saveDetails(
  tx: Tx,
  cycle: CycleWithDocs,
  patch: Record<string, unknown>,
  opts: { force?: boolean } = {},
) {
  if (cycle.kind !== 'initial') {
    throw new AppError(409, ErrorCode.VerificationLocked, 'Business details are only part of the first verification. Use a change request to update them.');
  }
  const keys = Object.keys(patch);
  for (const key of keys) {
    if (!isVerificationField(key)) throw AppError.validation(`Unknown field: ${key}`);
    if (!opts.force && !isFieldEditable(cycle, key)) {
      throw new AppError(409, ErrorCode.VerificationLocked, 'Only the details the reviewer flagged can be changed right now.');
    }
  }
  const details = { ...cycle.details, ...patch };
  const fieldReviews = { ...cycle.fieldReviews };
  for (const key of keys) delete fieldReviews[key];
  await tx.update(kycReverifications).set({ details, fieldReviews }).where(eq(kycReverifications.id, cycle.id));
}

export async function saveDocument(
  tx: Tx,
  cycle: CycleWithDocs,
  kind: string,
  url: string,
  opts: { force?: boolean } = {},
) {
  if (!opts.force) assertDocumentEditable(cycle.status, cycle.documents.find((d) => d.kind === kind));
  return upsertKycDocument(tx as unknown as Database, cycle.id, kind, url);
}

// ------------------------------------------------------------------ submit

/** What is still missing for this cycle to be submittable (empty = ready). */
export function missingForSubmit(cycle: CycleWithDocs, req: Requirements) {
  const docs = cycle.documents;
  const missingDocs = req.requiredDocs.filter((kind) => {
    const d = docs.find((x) => x.kind === kind);
    return !d || (d.status !== 'pending_review' && d.status !== 'verified');
  });
  const fields: VerificationField[] =
    cycle.kind === 'initial' ? missingFields(cycle.details, req.fields) : [];
  const unfixed = Object.entries(cycle.fieldReviews)
    .filter(([, r]) => r.status === 'needs_change')
    .map(([k]) => k);
  const rejectedDocs = docs.filter((d) => d.status === 'rejected').map((d) => d.kind);
  return { fields, documents: missingDocs, unfixedFields: unfixed, rejectedDocuments: rejectedDocs };
}

export async function submitCycle(tx: Tx, cycle: CycleWithDocs, input: { note?: string | undefined }, req: Requirements) {
  if (!['pending', 'changes_requested', 'overdue'].includes(cycle.status)) {
    throw new AppError(
      409,
      ErrorCode.VerificationLocked,
      cycle.status === 'submitted' ? 'Your verification is already under review.' : 'This verification is closed.',
    );
  }
  const gap = missingForSubmit(cycle, req);
  if (
    gap.fields.length || gap.documents.length || gap.unfixedFields.length || gap.rejectedDocuments.length
  ) {
    throw new AppError(422, ErrorCode.VerificationIncomplete, 'Complete every required item before submitting.', gap);
  }
  await tx
    .update(kycReverifications)
    .set({ status: 'submitted', submittedAt: new Date(), retailerNote: input.note ?? null })
    .where(eq(kycReverifications.id, cycle.id));
  return loadCycle(tx, cycle.id);
}

export async function notifyAdminsOfSubmission(storeName: string, cycleId: string, kind: 'initial' | 'renewal') {
  await notifyAllAdmins({
    kind: 'compliance',
    title: kind === 'initial' ? 'New store submitted for verification' : 'KYC documents submitted',
    body: `${storeName} submitted ${kind === 'initial' ? 'their details and documents' : 'their KYC documents'} for review.`,
    deepLink: `/admin/compliance/${cycleId}`,
  }).catch(() => undefined);
}
