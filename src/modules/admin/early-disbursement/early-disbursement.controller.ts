import { desc, eq } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { earlyDisbursementRequests } from '@/db/schema/index.js';
import { gateMoneyAction } from '@/shared/approvals/gate.js';
import { casStatus } from '@/shared/db/cas.js';
import { defaultVerifiedBankAccountId, selectOrdersWithinAmount } from '@/shared/settlement/early-disbursement.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { runCycle } from '@/shared/settlement/run-cycle.js';
import { notifyStoreAccounts } from '@/shared/notify-store.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import type { ExecuteBody, ListDecisionsQuery, RejectBody } from './early-disbursement.validators.js';

type Auth = AccessTokenPayload;

function shapeRequest(
  r: typeof earlyDisbursementRequests.$inferSelect & {
    store?: { legalName: string } | null;
  },
) {
  return {
    id: r.id,
    storeId: r.storeId,
    storeName: r.store?.legalName ?? r.storeId,
    amountPaise: r.amountPaise,
    reason: r.reason,
    status: r.status,
    requestedAt: r.requestedAt.toISOString(),
    decidedAt: r.decidedAt ? r.decidedAt.toISOString() : null,
    decisionNote: r.decisionNote,
  };
}

export async function listDecisions(input: { query: z.infer<typeof ListDecisionsQuery> }) {
  const rows = await db.query.earlyDisbursementRequests.findMany({
    where: input.query.status
      ? eq(earlyDisbursementRequests.status, input.query.status)
      : undefined,
    orderBy: desc(earlyDisbursementRequests.requestedAt),
    limit: input.query.limit,
    with: { store: true },
  });

  return ok(rows.map(shapeRequest));
}

async function loadRequest(id: string) {
  const r = await db.query.earlyDisbursementRequests.findFirst({
    where: eq(earlyDisbursementRequests.id, id),
  });
  if (!r) throw new AppError(404, ErrorCode.NotFound, 'Request not found');
  return r;
}

export async function approveDecision(input: { id: string; auth: Auth }) {
  const { id, auth } = input;
  const r = await loadRequest(id);
  await db.transaction(async (tx) => {
    // Only one admin can move a pending request: a double click or two admins cannot both win.
    await casStatus(tx, earlyDisbursementRequests, id, 'pending', {
      status: 'approved',
      decidedAt: new Date(),
      decidedByAccountId: auth.sub,
    });
    await gateMoneyAction(tx, {
      auth,
      action: 'early_disbursement.approve',
      resourceKind: 'early_disbursement',
      resourceId: id,
      after: { storeId: r.storeId, amountPaise: r.amountPaise },
    });
  });
  return ok({ id, status: 'approved' });
}

/**
 * Pays an approved request: whole closed orders, oldest first, within the requested amount.
 * The request becomes `executed` in the SAME transaction that creates the payout, so a request
 * can never produce two payouts, and a failed payout leaves the request approved.
 */
export async function executeDecision(input: { id: string; auth: Auth; body: z.infer<typeof ExecuteBody> }) {
  const { id, auth, body } = input;
  const r = await loadRequest(id);
  if (r.status !== 'approved') {
    throw new AppError(409, ErrorCode.InvalidState, 'Request must be approved before execute');
  }
  const bankAccountId = await defaultVerifiedBankAccountId(db, r.storeId);
  const cutoff = new Date();
  const { orderIds } = await selectOrdersWithinAmount(db, {
    storeId: r.storeId,
    cutoff,
    amountPaise: r.amountPaise,
  });
  const result = await runCycle({
    storeId: r.storeId,
    cutoff,
    bankAccountId,
    actor: { type: 'admin', id: auth.sub },
    only: { kind: 'early', orderIds },
    gate: (tx, aggregate) =>
      gateMoneyAction(tx, {
        auth,
        action: 'early_disbursement.execute',
        resourceKind: 'early_disbursement',
        resourceId: id,
        approval: {
          kind: 'early_disbursement',
          subjectId: id,
          // Bound to the request, not to the figures computed at execution time.
          payload: { requestId: id, storeId: r.storeId, amountPaise: r.amountPaise },
          amountPaise: r.amountPaise,
          approvalId: body.approvalId,
          reason: body.reason,
        },
        after: { orderCount: aggregate.orderCount, netPaise: Number(aggregate.netPaise) },
      }),
    onCreated: async (tx, created) => {
      await casStatus(tx, earlyDisbursementRequests, id, 'approved', {
        status: 'executed',
        payoutId: created.payoutId,
      });
    },
  });
  await notifyStoreAccounts({
    storeId: r.storeId,
    kind: 'payout',
    title: 'Early disbursement approved',
    body: `Off-cycle payout ${result.payoutId} created.`,
    deepLink: `/payouts/${result.payoutId}`,
    payload: { payoutId: result.payoutId, source: 'early_disbursement', requestId: id },
  }).catch(() => undefined);
  return ok({ requestId: id, payoutId: result.payoutId });
}

export async function rejectDecision(input: {
  id: string;
  auth: Auth;
  body: z.infer<typeof RejectBody>;
}) {
  const { id, auth, body } = input;
  await loadRequest(id);
  await db.transaction(async (tx) => {
    await casStatus(tx, earlyDisbursementRequests, id, 'pending', {
      status: 'rejected',
      decidedAt: new Date(),
      decidedByAccountId: auth.sub,
      decisionNote: body.reason,
    });
    await gateMoneyAction(tx, {
      auth,
      action: 'early_disbursement.reject',
      resourceKind: 'early_disbursement',
      resourceId: id,
      note: body.reason,
    });
  });
  return ok({ id, status: 'rejected' });
}
