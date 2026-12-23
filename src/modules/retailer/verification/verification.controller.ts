import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { retailerAccounts, retailerStores } from '@/db/schema/index.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import {
  currentCycleFor,
  findLastDecided,
  loadCycle,
  notifyAdminsOfSubmission,
  saveDetails,
  saveDocument,
  submitCycle,
} from '@/shared/kyc/cycles.js';
import { approveCycle, SYSTEM_ACTOR } from '@/shared/kyc/decide.js';
import { kycDocLabel } from '@/shared/kyc/doc-kinds.js';
import { VERIFICATION_FIELD_LABELS } from '@/shared/kyc/fields.js';
import { loadRequirements } from '@/shared/kyc/requirements.js';
import { shapeKycCycle } from '@/shared/kyc/serialize.js';
import { findOpenCycle } from '@/shared/kyc/cycles.js';
import type { DetailsBody, DocumentBody, DocumentParam, SubmitBody } from './verification.validators.js';

type Auth = AccessTokenPayload;

async function ownStore(accountId: string) {
  const account = await db.query.retailerAccounts.findFirst({ where: eq(retailerAccounts.id, accountId), columns: { storeId: true } });
  if (!account?.storeId) throw new AppError(404, ErrorCode.NotFound, 'Store not found');
  const store = await db.query.retailerStores.findFirst({
    where: eq(retailerStores.id, account.storeId),
    columns: { id: true, legalName: true, verifiedAt: true },
  });
  if (!store) throw new AppError(404, ErrorCode.NotFound, 'Store not found');
  return store;
}

/** What the screen needs in one call: the state, what is asked for, and the cycle to work in. */
export async function getVerification(input: { auth: Auth }) {
  const store = await ownStore(input.auth.sub);
  const req = await loadRequirements();
  const cycle = store.verifiedAt
    ? await findOpenCycle(db, store.id, 'renewal')
    : await db.transaction((tx) => currentCycleFor(tx, store));
  const last = await findLastDecided(db, store.id);
  const lastDecision = last
    ? { kind: last.kind, status: last.status, reason: last.decisionReason, decidedAt: last.decidedAt?.toISOString() ?? null }
    : null;
  return ok({
    verified: !!store.verifiedAt,
    verifiedAt: store.verifiedAt?.toISOString() ?? null,
    requirements: {
      fields: req.fields.map((key) => ({ key, label: VERIFICATION_FIELD_LABELS[key] })),
      requiredDocs: req.requiredDocs.map((kind) => ({ kind, label: kycDocLabel(kind) })),
      optionalDocs: req.optionalDocs.map((kind) => ({ kind, label: kycDocLabel(kind) })),
    },
    cycle: cycle ? shapeKycCycle(cycle, req, store) : null,
    lastDecision,
  });
}

async function respond(cycleId: string, storeName: string) {
  const req = await loadRequirements();
  return ok(shapeKycCycle(await loadCycle(db, cycleId), req, { legalName: storeName }));
}

export async function putDetails(input: { auth: Auth; body: z.infer<typeof DetailsBody> }) {
  const store = await ownStore(input.auth.sub);
  const cycleId = await db.transaction(async (tx) => {
    const cycle = await currentCycleFor(tx, store);
    await saveDetails(tx, cycle, input.body);
    return cycle.id;
  });
  return respond(cycleId, store.legalName);
}

export async function putDocument(input: {
  auth: Auth;
  params: z.infer<typeof DocumentParam>;
  body: z.infer<typeof DocumentBody>;
}) {
  const store = await ownStore(input.auth.sub);
  const cycleId = await db.transaction(async (tx) => {
    const cycle = await currentCycleFor(tx, store);
    await saveDocument(tx, cycle, input.params.kind, input.body.url);
    return cycle.id;
  });
  return respond(cycleId, store.legalName);
}

export async function submit(input: { auth: Auth; body: z.infer<typeof SubmitBody> }) {
  const store = await ownStore(input.auth.sub);
  const req = await loadRequirements();
  const submitted = await db.transaction(async (tx) => {
    const cycle = await currentCycleFor(tx, store);
    return submitCycle(tx, cycle, input.body, req);
  });
  await notifyAdminsOfSubmission(store.legalName, submitted.id, submitted.kind);
  if (req.autoApprove) {
    await approveCycle(db, submitted.id, { actor: SYSTEM_ACTOR, auto: true, reason: 'Approved automatically: every required item was provided' });
  }
  return respond(submitted.id, store.legalName);
}

