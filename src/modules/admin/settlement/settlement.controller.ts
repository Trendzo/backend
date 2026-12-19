import { and, desc, eq, sql, sum } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { billingStatements, payouts, settlementExceptions } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { previewCycle, runCycle } from '@/shared/settlement/run-cycle.js';
import { recordAudit } from '@/shared/audit.js';
import { casStatus } from '@/shared/db/cas.js';
import { requireApproval } from '@/shared/approvals/approvals.js';
import { computeCycleAggregate } from '@/shared/settlement/payout-math.js';
import { findOwedOrderIds, reconstructLegacyPayouts } from '@/shared/settlement/reconstruct.js';
import { normalizeUtr, retryPayout, transitionPayout } from '@/shared/settlement/transition-payout.js';
import { runMonthlyClose } from '@/shared/settlement/statement.js';
import type { Executor } from '@/shared/db/executor.js';
import { matchBankStatement, parseBankStatementCsv } from '@/shared/settlement/bank-statement.js';
import type {
  BankStatementBody,
  CancelPayoutBody,
  InitiateBody,
  ExceptionListQuery,
  HistoricalRunBody,
  OwedQuery,
  ResolveExceptionBody,
  BillingCloseBody,
  BillingStatementsQuery,
  MarkCompleteBody,
  MarkFailedBody,
  PayoutListQuery,
  PayoutPreviewBody,
  PayoutRunBody,
} from './settlement.validators.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';

function formatPeriod(start: Date, end: Date): string {
  const opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
  const s = start.toLocaleDateString('en-IN', opts);
  const e = end.toLocaleDateString('en-IN', { ...opts, year: 'numeric' });
  return `${s}–${e}`;
}

function mapStatus(status: string): string {
  return status === 'completed' ? 'paid' : status;
}

function maskAccount(accountNumber: string): string {
  return `•••• ${accountNumber.slice(-4)}`;
}

export async function listPayouts(input: { query: z.infer<typeof PayoutListQuery> }) {
  const { query } = input;
  const conditions = [];
  if (query.storeId) conditions.push(eq(payouts.storeId, query.storeId));
  if (query.status) conditions.push(eq(payouts.status, query.status));

  const rows = await db.query.payouts.findMany({
    where: conditions.length > 0 ? and(...conditions) : undefined,
    orderBy: desc(payouts.createdAt),
    limit: query.limit,
    with: { store: true, bankAccount: true },
  });

  return ok(
    rows.map((p) => ({
      id: p.id,
      storeId: p.storeId,
      storeName: p.store?.legalName ?? p.storeId,
      period: formatPeriod(p.cycleStart, p.cycleEnd),
      amountPaise: Number(p.netPaise),
      status: mapStatus(p.status),
      bankAccountMasked: p.bankAccount ? maskAccount(p.bankAccount.accountNumber) : '—',
      bankConfirmationRef: p.bankConfirmationRef,
      retryCount: p.retryCount,
      initiatedAt: p.initiatedAt ? p.initiatedAt.toISOString() : null,
      settledAt: p.completedAt ? p.completedAt.toISOString() : null,
      createdAt: p.createdAt.toISOString(),
    })),
  );
}

export async function getPayout(id: string) {
  const p = await db.query.payouts.findFirst({
    where: eq(payouts.id, id),
    with: { store: true, bankAccount: true },
  });
  if (!p) throw new AppError(404, ErrorCode.NotFound, 'Payout not found');

  const deductions: Array<{ kind: string; label: string; amountPaise: number }> = [];
  if (Number(p.commissionPaise) > 0)
    deductions.push({
      kind: 'commission',
      label: 'Platform commission',
      amountPaise: Number(p.commissionPaise),
    });
  if (Number(p.commissionTaxPaise) > 0)
    deductions.push({
      kind: 'commission_tax',
      label: 'GST on commission',
      amountPaise: Number(p.commissionTaxPaise),
    });
  if (Number(p.refundsHeldPaise) > 0)
    deductions.push({
      kind: 'refunds',
      label: 'Refunds held',
      amountPaise: Number(p.refundsHeldPaise),
    });
  if (Number(p.adjustmentsPaise) !== 0)
    deductions.push({
      kind: 'adjustments',
      label: 'Adjustments',
      amountPaise: Math.abs(Number(p.adjustmentsPaise)),
    });

  return ok({
    id: p.id,
    storeId: p.storeId,
    storeName: p.store?.legalName ?? p.storeId,
    period: formatPeriod(p.cycleStart, p.cycleEnd),
    cycleStart: p.cycleStart.toISOString(),
    cycleEnd: p.cycleEnd.toISOString(),
    grossPaise: Number(p.grossPaise),
    commissionPaise: Number(p.commissionPaise),
    commissionTaxPaise: Number(p.commissionTaxPaise),
    refundsHeldPaise: Number(p.refundsHeldPaise),
    adjustmentsPaise: Number(p.adjustmentsPaise),
    netPaise: Number(p.netPaise),
    amountPaise: Number(p.netPaise),
    status: mapStatus(p.status),
    bankAccountMasked: p.bankAccount ? maskAccount(p.bankAccount.accountNumber) : '—',
    bankConfirmationRef: p.bankConfirmationRef,
    retryCount: p.retryCount,
    initiatedAt: p.initiatedAt ? p.initiatedAt.toISOString() : null,
    settledAt: p.completedAt ? p.completedAt.toISOString() : null,
    statementUrl: p.statementUrl,
    createdAt: p.createdAt.toISOString(),
    deductions,
  });
}

export async function getTailOfCycle() {
  const failed = await db.query.payouts.findMany({
    where: eq(payouts.status, 'failed'),
    orderBy: desc(payouts.createdAt),
    with: { store: true },
  });

  return ok(
    failed.map((p) => ({
      storeId: p.storeId,
      storeName: p.store?.legalName ?? p.storeId,
      period: formatPeriod(p.cycleStart, p.cycleEnd),
      unreconciledPaise: Number(p.netPaise),
      reasonHints: ['Failed bank transfer', `Payout ID: ${p.id}`],
    })),
  );
}

export async function previewPayoutCycle(input: { body: z.infer<typeof PayoutPreviewBody> }) {
  const aggregate = await previewCycle({
    storeId: input.body.storeId,
    cutoff: new Date(input.body.cutoff),
  });
  return ok(serializeAggregate(aggregate));
}

type ApprovalInput = { approvalId?: string | undefined; reason?: string | undefined };

/**
 * One gate for every payout money action: second-admin approval above the threshold (a lone
 * admin must give a reason below it), and an audit row that commits with the action.
 */
function payoutGate<R extends { id: string; storeId: string; netPaise: bigint }>(opts: {
  auth: AccessTokenPayload;
  action: string;
  approval?: { kind: string; payload: (row: R) => Record<string, unknown> } | undefined;
  input?: ApprovalInput | undefined;
  note?: string | undefined;
}) {
  return async (tx: Executor, row: R) => {
    let outcome: Record<string, unknown> = {};
    if (opts.approval) {
      outcome = await requireApproval(tx, {
        kind: opts.approval.kind,
        subjectId: row.id,
        payload: opts.approval.payload(row),
        amountPaise: Number(row.netPaise),
        approvalId: opts.input?.approvalId,
        reason: opts.input?.reason,
      });
    }
    await recordAudit(
      {
        actor: opts.auth,
        action: opts.action,
        resourceKind: 'payout',
        resourceId: row.id,
        after: { storeId: row.storeId, netPaise: Number(row.netPaise), ...outcome },
        note: opts.note ?? opts.input?.reason ?? null,
      },
      { tx },
    );
  };
}

export async function runPayoutCycle(input: {
  body: z.infer<typeof PayoutRunBody>;
  auth: AccessTokenPayload;
}) {
  const { body, auth } = input;
  const cutoff = new Date(body.cutoff);
  const result = await runCycle({
    storeId: body.storeId,
    cutoff,
    bankAccountId: body.bankAccountId,
    actor: { type: 'admin', id: auth.sub },
    gate: async (tx, aggregate) => {
      const outcome = await requireApproval(tx, {
        kind: 'payout_run',
        subjectId: body.storeId,
        payload: { storeId: body.storeId, cutoff: cutoff.toISOString(), bankAccountId: body.bankAccountId },
        amountPaise: Number(aggregate.netPaise),
        approvalId: body.approvalId,
        reason: body.reason,
      });
      await recordAudit(
        {
          actor: auth,
          action: 'payout.run',
          resourceKind: 'payout',
          resourceId: body.storeId,
          after: { cutoff: cutoff.toISOString(), orderCount: aggregate.orderCount, netPaise: Number(aggregate.netPaise), ...outcome },
          note: body.reason ?? null,
        },
        { tx },
      );
    },
  });
  if (result.alreadyExisted) {
    throw new AppError(
      409,
      ErrorCode.InvalidState,
      `Payout for this cycle already exists: ${result.payoutId}`,
    );
  }
  return ok({
    payoutId: result.payoutId,
    aggregate: serializeAggregate(result.aggregate),
  });
}

export async function initiatePayout(input: {
  id: string;
  body: z.infer<typeof InitiateBody>;
  auth: AccessTokenPayload;
}) {
  const r = await transitionPayout({
    payoutId: input.id,
    toStatus: 'processing',
    actor: { type: 'admin', id: input.auth.sub },
    gate: payoutGate({
      auth: input.auth,
      action: 'payout.initiate',
      approval: { kind: 'payout_initiate', payload: (p) => ({ payoutId: p.id }) },
      input: input.body,
    }),
  });
  return ok(r);
}

export async function markPayoutComplete(input: {
  id: string;
  body: z.infer<typeof MarkCompleteBody>;
  auth: AccessTokenPayload;
}) {
  const utr = normalizeUtr(input.body.bankConfirmationRef);
  const r = await transitionPayout({
    payoutId: input.id,
    toStatus: 'completed',
    bankConfirmationRef: utr,
    actor: { type: 'admin', id: input.auth.sub },
    gate: payoutGate({
      auth: input.auth,
      action: 'payout.mark_complete',
      approval: { kind: 'payout_complete', payload: (p) => ({ payoutId: p.id, utr }) },
      input: input.body,
      note: `UTR ${utr}`,
    }),
  });
  return ok(r);
}

export async function markPayoutFailed(input: {
  id: string;
  body: z.infer<typeof MarkFailedBody>;
  auth: AccessTokenPayload;
}) {
  const r = await transitionPayout({
    payoutId: input.id,
    toStatus: 'failed',
    failureReason: input.body.reason,
    actor: { type: 'admin', id: input.auth.sub },
    gate: payoutGate({ auth: input.auth, action: 'payout.mark_failed', note: input.body.reason }),
  });
  return ok(r);
}

export async function cancelPayout(input: {
  id: string;
  body: z.infer<typeof CancelPayoutBody>;
  auth: AccessTokenPayload;
}) {
  const r = await transitionPayout({
    payoutId: input.id,
    toStatus: 'cancelled',
    reason: input.body.reason,
    actor: { type: 'admin', id: input.auth.sub },
    gate: payoutGate({ auth: input.auth, action: 'payout.cancel', note: input.body.reason }),
  });
  return ok(r);
}

export async function retryFailedPayout(input: { id: string; auth: AccessTokenPayload }) {
  const r = await retryPayout({
    payoutId: input.id,
    actor: { type: 'admin', id: input.auth.sub },
    gate: payoutGate({ auth: input.auth, action: 'payout.retry' }),
  });
  return ok(r);
}

/** Match a bank statement CSV to completed payouts by UTR + amount. */
export async function importBankStatement(input: {
  body: z.infer<typeof BankStatementBody>;
  auth: AccessTokenPayload;
}) {
  const parsed = parseBankStatementCsv(input.body.csv);
  const matches = await db.transaction(async (tx) => {
    const m = await matchBankStatement(tx, parsed.rows);
    await recordAudit(
      {
        actor: input.auth,
        action: 'payout.bank_statement_import',
        resourceKind: 'payout',
        after: {
          lines: parsed.rows.length,
          matched: m.filter((x) => x.result === 'matched').length,
          problems: m.filter((x) => !['matched', 'already_matched'].includes(x.result)).length,
        },
      },
      { tx },
    );
    return m;
  });
  return ok({
    errors: parsed.errors,
    results: matches.map((m) => ({ ...m, expectedPaise: m.expectedPaise === undefined ? undefined : Number(m.expectedPaise) })),
  });
}

export async function closeBillingPeriod(input: {
  body: z.infer<typeof BillingCloseBody>;
  auth: AccessTokenPayload;
}) {
  const r = await runMonthlyClose({ period: input.body.period, actor: input.auth });
  return ok({
    period: r.period,
    statementCount: r.statements.length,
    statements: r.statements.map((s) => ({
      storeId: s.storeId,
      statementId: s.statementId,
      alreadyExisted: s.alreadyExisted,
      netPayoutPaise: Number(s.netPayoutPaise),
    })),
  });
}

export async function listBillingStatements(input: { query: z.infer<typeof BillingStatementsQuery> }) {
  const conds = [];
  if (input.query.storeId) conds.push(eq(billingStatements.storeId, input.query.storeId));
  if (input.query.period) conds.push(eq(billingStatements.period, input.query.period));
  const rows = await db.query.billingStatements.findMany({
    where: conds.length > 0 ? and(...conds) : undefined,
    orderBy: desc(billingStatements.createdAt),
    limit: input.query.limit,
  });
  return ok(rows.map(shapeStatement));
}

export async function getBillingStatementPdf(input: { id: string }) {
  const row = await db.query.billingStatements.findFirst({
    where: eq(billingStatements.id, input.id),
  });
  if (!row) throw new AppError(404, ErrorCode.NotFound, 'Statement not found');
  if (!row.pdfUrl) {
    throw new AppError(409, ErrorCode.InvalidState, 'Statement PDF not yet rendered');
  }
  return ok({ statementId: row.id, period: row.period, pdfUrl: row.pdfUrl });
}

function shapeStatement(row: typeof billingStatements.$inferSelect) {
  return {
    id: row.id,
    storeId: row.storeId,
    legalEntityId: row.legalEntityId,
    period: row.period,
    commissionPaise: Number(row.commissionPaise),
    commissionTaxPaise: Number(row.commissionTaxPaise),
    addOnFeesPaise: Number(row.addOnFeesPaise),
    tcsPaise: Number(row.tcsPaise),
    disputeLiabilitiesPaise: Number(row.disputeLiabilitiesPaise),
    adjustmentsPaise: Number(row.adjustmentsPaise),
    netPayoutPaise: Number(row.netPayoutPaise),
    pdfUrl: row.pdfUrl,
    status: row.status,
    closedAt: row.closedAt ? row.closedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

function serializeAggregate(a: import('@/shared/settlement/payout-math.js').CycleAggregate) {
  return {
    grossPaise: Number(a.grossPaise),
    feesWithheldPaise: Number(a.feesWithheldPaise),
    returnedItemsPaise: Number(a.returnedItemsPaise),
    discountReimbursementPaise: Number(a.discountReimbursementPaise),
    storeCashHeldPaise: Number(a.storeCashHeldPaise),
    commissionPaise: Number(a.commissionPaise),
    commissionTaxPaise: Number(a.commissionTaxPaise),
    tcsPaise: Number(a.tcsPaise),
    refundsHeldPaise: Number(a.refundsHeldPaise),
    disputeHoldPaise: Number(a.disputeHoldPaise),
    adjustmentsPaise: Number(a.adjustmentsPaise),
    disputeLiabilitiesPaise: Number(a.disputeLiabilitiesPaise),
    recoveriesPaise: Number(a.recoveriesPaise),
    carriedInPaise: Number(a.carriedInPaise),
    carriedForwardPaise: Number(a.carriedForwardPaise),
    netPaise: Number(a.netPaise),
    orderCount: a.orderCount,
    includedOrderIds: a.includedOrderIds,
    activeHoldIds: a.activeHoldIds,
    unattachedAdjustmentIds: a.unattachedAdjustmentIds,
  };
}

/**
 * Per IST month: what was paid, and whether the month's statements are closed. A month is
 * `closed` only when every store that had a live payout in it has a closed statement.
 */
export async function getBillingConsole() {
  const month = sql<string>`to_char(${payouts.cycleEnd} AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM')`;
  const live = sql`${payouts.status} NOT IN ('failed', 'superseded', 'cancelled')`;
  const rows = await db
    .select({
      period: month,
      storesIncluded: sql<number>`COUNT(DISTINCT ${payouts.storeId})::int`,
      totalGrossPaise: sum(payouts.grossPaise),
      totalCommissionPaise: sum(payouts.commissionPaise),
      totalNetPaise: sum(payouts.netPaise),
      anyProcessing: sql<boolean>`BOOL_OR(${payouts.status} = 'processing')`,
    })
    .from(payouts)
    .where(live)
    .groupBy(month)
    .orderBy(desc(month));

  const closedByPeriod = new Map(
    (
      await db
        .select({ period: billingStatements.period, n: sql<number>`COUNT(*)::int` })
        .from(billingStatements)
        .where(eq(billingStatements.status, 'closed'))
        .groupBy(billingStatements.period)
    ).map((r) => [r.period, r.n]),
  );

  return ok(
    rows.map((r) => {
      const closedStores = closedByPeriod.get(r.period) ?? 0;
      const status: 'open' | 'closing' | 'closed' =
        closedStores >= r.storesIncluded ? 'closed' : r.anyProcessing ? 'closing' : 'open';
      return {
        period: r.period,
        status,
        storesIncluded: r.storesIncluded,
        statementsClosed: closedStores,
        totalGrossPaise: Number(r.totalGrossPaise ?? 0),
        totalCommissionPaise: Number(r.totalCommissionPaise ?? 0),
        totalNetPaise: Number(r.totalNetPaise ?? 0),
      };
    }),
  );
}

/** Rebuild which orders legacy payouts paid, and report what cannot be proven. Idempotent. */
export async function reconstructLegacy(input: { auth: AccessTokenPayload }) {
  const report = await db.transaction(async (tx) => {
    const r = await reconstructLegacyPayouts(tx);
    await recordAudit(
      { actor: input.auth, action: 'settlement.reconstruct_legacy', resourceKind: 'payout', after: r },
      { tx },
    );
    return r;
  });
  return ok(report);
}

/** What history owes: closed pre-cut-over orders no payout claimed (and no open exception doubts). */
export async function getOwed(input: { query: z.infer<typeof OwedQuery> }) {
  const orderIds = await findOwedOrderIds(db, input.query);
  if (!input.query.storeId) return ok({ orderCount: orderIds.length, orderIds });
  const agg = await computeCycleAggregate(db, {
    storeId: input.query.storeId,
    cutoff: new Date(),
    orderIds,
  });
  return ok({ ...serializeAggregate(agg), orderIds });
}

export async function listExceptions(input: { query: z.infer<typeof ExceptionListQuery> }) {
  const rows = await db
    .select()
    .from(settlementExceptions)
    .where(input.query.status ? eq(settlementExceptions.status, input.query.status) : undefined)
    .orderBy(desc(settlementExceptions.createdAt))
    .limit(input.query.limit);
  return ok(
    rows.map((r) => ({
      ...r,
      expectedPaise: Number(r.expectedPaise),
      foundPaise: Number(r.foundPaise),
    })),
  );
}

export async function resolveException(input: {
  id: string;
  body: z.infer<typeof ResolveExceptionBody>;
  auth: AccessTokenPayload;
}) {
  await db.transaction(async (tx) => {
    const row = await casStatus(tx, settlementExceptions, input.id, 'open', {
      status: 'resolved',
      resolutionNote: input.body.note,
      resolvedBy: input.auth.sub,
      resolvedAt: new Date(),
    });
    await recordAudit(
      {
        actor: input.auth,
        action: 'settlement.exception_resolved',
        resourceKind: 'settlement_exception',
        resourceId: row.id,
        note: input.body.note,
      },
      { tx },
    );
  });
  return ok({ id: input.id, status: 'resolved' });
}

/** Pay owed historical orders. Maker-checker above the configured threshold; audited in the same transaction. */
export async function runHistoricalSettlement(input: {
  body: z.infer<typeof HistoricalRunBody>;
  auth: AccessTokenPayload;
}) {
  const { body, auth } = input;
  const orderIds = [...new Set(body.orderIds)].sort();
  const result = await runCycle({
    storeId: body.storeId,
    cutoff: new Date(),
    bankAccountId: body.bankAccountId,
    actor: { type: 'admin', id: auth.sub },
    historicalOrderIds: orderIds,
    gate: async (tx, aggregate) => {
      const outcome = await requireApproval(tx, {
        kind: 'historical_settlement',
        subjectId: body.storeId,
        payload: { storeId: body.storeId, orderIds, bankAccountId: body.bankAccountId },
        amountPaise: Number(aggregate.netPaise),
        approvalId: body.approvalId,
        reason: body.reason,
      });
      await recordAudit(
        {
          actor: auth,
          action: 'settlement.historical_run',
          resourceKind: 'payout',
          resourceId: body.storeId,
          after: { orderCount: orderIds.length, netPaise: Number(aggregate.netPaise), ...outcome },
        },
        { tx },
      );
    },
  });
  return ok({ payoutId: result.payoutId, aggregate: serializeAggregate(result.aggregate) });
}
