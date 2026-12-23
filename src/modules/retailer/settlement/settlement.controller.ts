import { and, count, desc, eq, isNotNull, notInArray } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import type { bankAccounts } from '@/db/schema/index.js';
import {
  billingStatements,
  payoutAdjustments,
  payoutHolds,
  payoutOrders,
  payouts,
  postPayoutRecoveries,
  retailerAccounts,
  retailerStores,
} from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { payoutDeductions } from '@/shared/settlement/deductions.js';
import { computeAwaitingClose } from '@/shared/settlement/payout-math.js';
import { buildRetailerStatement, type RetailerStatement } from '@/shared/settlement/retailer-statement.js';
import { statementPdfUrl } from '@/shared/settlement/statement.js';
import { tcsByGstin } from '@/shared/settlement/tcs-csv.js';
import { tdsDeductions } from '@/shared/settlement/tds-report.js';
import { parseReturnPeriod } from '@/shared/time/ist.js';
import { previewCycle } from '@/shared/settlement/run-cycle.js';
import type { LimitQuery } from './settlement.validators.js';

type Auth = AccessTokenPayload;

function maskAccount(accountNumber: string): string {
  return `•••• ${accountNumber.slice(-4)}`;
}

function formatPeriod(start: Date, end: Date): string {
  const opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
  const s = start.toLocaleDateString('en-IN', opts);
  const e = end.toLocaleDateString('en-IN', { ...opts, year: 'numeric' });
  return `${s}–${e}`;
}

function mapStatus(status: string): string {
  return status === 'completed' ? 'paid' : status;
}

function shapePayoutRow(
  p: typeof payouts.$inferSelect,
  bankAccount: typeof bankAccounts.$inferSelect | null,
) {
  return {
    id: p.id,
    storeId: p.storeId,
    period: formatPeriod(p.cycleStart, p.cycleEnd),
    cycleStart: p.cycleStart.toISOString(),
    cycleEnd: p.cycleEnd.toISOString(),
    grossPaise: Number(p.grossPaise),
    commissionPaise: Number(p.commissionPaise),
    commissionTaxPaise: Number(p.commissionTaxPaise),
    tcsPaise: Number(p.tcsPaise),
    tdsPaise: Number(p.tdsPaise),
    refundsHeldPaise: Number(p.refundsHeldPaise),
    adjustmentsPaise: Number(p.adjustmentsPaise),
    amountPaise: Number(p.netPaise),
    netPaise: Number(p.netPaise),
    status: mapStatus(p.status),
    bankAccountMasked: bankAccount ? maskAccount(bankAccount.accountNumber) : '—',
    bankConfirmationRef: p.bankConfirmationRef,
    retryCount: 0,
    initiatedAt: p.initiatedAt ? p.initiatedAt.toISOString() : null,
    settledAt: p.completedAt ? p.completedAt.toISOString() : null,
    statementUrl: p.statementUrl,
    createdAt: p.createdAt.toISOString(),
  };
}

async function getStoreId(retailerId: string): Promise<string> {
  const retailer = await db.query.retailerAccounts.findFirst({
    where: eq(retailerAccounts.id, retailerId),
  });
  if (!retailer?.storeId) throw new AppError(404, ErrorCode.NotFound, 'Store not found');
  return retailer.storeId;
}

function payoutStatusToBillingStatus(status: string): 'open' | 'closing' | 'closed' {
  if (status === 'completed' || status === 'paid') return 'closed';
  if (status === 'processing') return 'closing';
  return 'open';
}

async function shapeBillingStatement(p: typeof payouts.$inferSelect) {
  const [countResult] = await db.select({ count: count() }).from(payoutOrders).where(eq(payoutOrders.payoutId, p.id));

  return {
    id: p.id,
    period: formatPeriod(p.cycleStart, p.cycleEnd),
    storeId: p.storeId,
    status: payoutStatusToBillingStatus(p.status),
    ordersCount: countResult?.count ?? 0,
    grossPaise: Number(p.grossPaise),
    commissionPaise: Number(p.commissionPaise),
    commissionTaxPaise: Number(p.commissionTaxPaise),
    tcsPaise: Number(p.tcsPaise),
    tdsPaise: Number(p.tdsPaise),
    refundsPaise: Number(p.refundsHeldPaise),
    holdsPaise: Number(p.disputeHoldPaise),
    adjustmentsPaise: Number(p.adjustmentsPaise),
    netPaise: Number(p.netPaise),
    generatedAt: p.createdAt.toISOString(),
  };
}

export async function listPayouts(input: { auth: Auth; query: z.infer<typeof LimitQuery> }) {
  const storeId = await getStoreId(input.auth.sub);

  const rows = await db.query.payouts.findMany({
    where: eq(payouts.storeId, storeId),
    orderBy: desc(payouts.createdAt),
    limit: input.query.limit,
    with: { bankAccount: true },
  });

  return ok(rows.map((p) => shapePayoutRow(p, p.bankAccount)));
}

export async function getPayout(input: { auth: Auth; id: string }) {
  const storeId = await getStoreId(input.auth.sub);

  const p = await db.query.payouts.findFirst({
    where: and(eq(payouts.id, input.id), eq(payouts.storeId, storeId)),
    with: { bankAccount: true },
  });
  if (!p) throw new AppError(404, ErrorCode.NotFound, 'Payout not found');

  return ok({
    ...shapePayoutRow(p, p.bankAccount),
    deductions: payoutDeductions(p),
  });
}

export async function listBillingStatements(input: {
  auth: Auth;
  query: z.infer<typeof LimitQuery>;
}) {
  const storeId = await getStoreId(input.auth.sub);

  const rows = await db.query.payouts.findMany({
    where: eq(payouts.storeId, storeId),
    orderBy: desc(payouts.createdAt),
    limit: input.query.limit,
  });

  return ok(await Promise.all(rows.map((p) => shapeBillingStatement(p))));
}

export async function getBillingStatement(input: { auth: Auth; id: string }) {
  const storeId = await getStoreId(input.auth.sub);

  const p = await db.query.payouts.findFirst({
    where: and(eq(payouts.id, input.id), eq(payouts.storeId, storeId)),
  });
  if (!p) throw new AppError(404, ErrorCode.NotFound, 'Statement not found');

  const statement = await shapeBillingStatement(p);
  const bookings = await db.query.payoutAdjustments.findMany({
    where: and(eq(payoutAdjustments.payoutId, p.id), eq(payoutAdjustments.kind, 'dispute_liability')),
  });
  return ok({
    ...statement,
    liabilityBookings: bookings.map((b) => ({
      id: b.id,
      issueId: b.sourceIssueId ?? '',
      description: b.reason,
      // The amount charged to the store; a credit back to it is negative.
      amountPaise: Number(b.direction === 'debit' ? b.amountPaise : -b.amountPaise),
    })),
  });
}

/**
 * §18 — What the retailer will be paid and when. "Payable now" is exactly what an admin run
 * with a cut-off of this instant would pay (same function, same rows); "awaiting return
 * window" is delivered orders that become payable once they close.
 */
export async function getUpcomingPayout(input: { auth: Auth }) {
  const storeId = await getStoreId(input.auth.sub);
  const store = await db.query.retailerStores.findFirst({ where: eq(retailerStores.id, storeId) });
  if (!store) throw new AppError(404, ErrorCode.NotFound, 'Store not found');

  const [lastLive] = await db
    .select({ cycleEnd: payouts.cycleEnd })
    .from(payouts)
    .where(and(eq(payouts.storeId, storeId), notInArray(payouts.status, ['failed', 'superseded', 'cancelled'])))
    .orderBy(desc(payouts.cycleEnd))
    .limit(1);
  const sinceDate = lastLive?.cycleEnd ?? new Date(0);
  const nextCycleDate = new Date(sinceDate.getTime() + store.payoutCadenceDays * 24 * 60 * 60 * 1000);

  const payable = await previewCycle({ storeId, cutoff: new Date() });
  const awaiting = await computeAwaitingClose(db, storeId);

  return ok({
    storeId,
    nextCycleDate: nextCycleDate.toISOString(),
    payoutCadenceDays: store.payoutCadenceDays,
    /** Signed: negative means the store owes the platform and the shortfall carries forward. */
    outstandingPayable: Number(payable.rawNetPaise),
    grossPaise: Number(payable.grossPaise),
    feesWithheldPaise: Number(payable.feesWithheldPaise),
    returnedItemsPaise: Number(payable.returnedItemsPaise),
    /** Platform-funded discounts added back, so promotions never come out of the retailer. */
    discountReimbursementPaise: Number(payable.discountReimbursementPaise),
    storeCashHeldPaise: Number(payable.storeCashHeldPaise),
    commissionPaise: Number(payable.commissionPaise),
    commissionTaxPaise: Number(payable.commissionTaxPaise),
    tcsPaise: Number(payable.tcsPaise),
    tdsPaise: Number(payable.tdsPaise),
    refundsPaise: Number(payable.refundsHeldPaise),
    heldPaise: Number(payable.disputeHoldPaise),
    pendingAdjustmentsPaise: Number(payable.adjustmentsPaise + payable.disputeLiabilitiesPaise),
    recoveriesPaise: Number(payable.recoveriesPaise),
    carriedInPaise: Number(payable.carriedInPaise),
    orderBreakdown: payable.orders.map(({ orderId, settlement: s }) => ({
      orderId,
      gross: s.grossPaise,
      discountReimbursement: s.reimbursementPaise,
      commission: s.commissionPaise,
      tcs: s.tcsPaise,
      tds: s.tdsPaise,
      net: s.netPaise,
    })),
    orderCount: payable.orderCount,
    awaitingReturnWindow: {
      orderCount: awaiting.orders.length,
      netPaise: Number(awaiting.totals.netPaise),
    },
  });
}

/** §18 — Per-payout itemised deductions for retailer drill-down. */
export async function getPayoutDeductions(input: { auth: Auth; id: string }) {
  const storeId = await getStoreId(input.auth.sub);
  const p = await db.query.payouts.findFirst({
    where: and(eq(payouts.id, input.id), eq(payouts.storeId, storeId)),
  });
  if (!p) throw new AppError(404, ErrorCode.NotFound, 'Payout not found');

  const holds = await db.query.payoutHolds.findMany({
    where: eq(payoutHolds.payoutId, p.id),
  });
  const adjustments = await db.query.payoutAdjustments.findMany({
    where: eq(payoutAdjustments.payoutId, p.id),
  });
  const recoveries = await db.query.postPayoutRecoveries.findMany({
    where: eq(postPayoutRecoveries.payoutCycleId, p.id),
  });

  return ok({
    payoutId: p.id,
    cycle: { start: p.cycleStart.toISOString(), end: p.cycleEnd.toISOString() },
    breakdown: {
      grossPaise: Number(p.grossPaise),
      commissionPaise: Number(p.commissionPaise),
      commissionTaxPaise: Number(p.commissionTaxPaise),
      refundsHeldPaise: Number(p.refundsHeldPaise),
      tcsPaise: Number(p.tcsPaise),
      tdsPaise: Number(p.tdsPaise),
      priorOverPayoutsPaise: recoveries.reduce((s, r) => s + r.refundedPaise, 0),
      disputeHoldPaise: Number(p.disputeHoldPaise),
      adjustmentsPaise: Number(p.adjustmentsPaise),
      netPaise: Number(p.netPaise),
    },
    holds: holds.map((h) => ({
      id: h.id,
      disputeId: h.disputeId,
      amountPaise: Number(h.amountPaise),
      reason: h.reason,
      status: h.status,
    })),
    adjustments: adjustments.map((a) => ({
      id: a.id,
      direction: a.direction,
      amountPaise: Number(a.amountPaise),
      reason: a.reason,
    })),
    recoveries: recoveries.map((r) => ({
      id: r.id,
      refundId: r.refundId,
      orderId: r.orderId,
      refundedPaise: r.refundedPaise,
      plannedDebitPaise: r.plannedDebitPaise,
      reason: r.reason,
      status: r.status,
    })),
  });
}

/**
 * §18 — Billing statement PDF (retailer-scoped).
 *
 * `GET /billing-statements` lists PAYOUT ids (one row per payout cycle) while the rendered PDFs
 * live on the monthly `billing_statements` rows, so this accepts either id:
 *   1. a `billing_statements` id (original behaviour, unchanged);
 *   2. a payout id (what the list returns): the payout's own `statementUrl` when it has one,
 *      otherwise the monthly statement for the month the payout cycle ended in (the same
 *      UTC-month grouping `runMonthlyClose` uses).
 * 404 unknown id (or another store's); 409 while no PDF has been rendered yet.
 */
export async function getBillingStatementPdf(input: { auth: Auth; id: string }) {
  const storeId = await getStoreId(input.auth.sub);
  const row = await db.query.billingStatements.findFirst({
    where: and(eq(billingStatements.id, input.id), eq(billingStatements.storeId, storeId)),
  });
  if (row) return ok({ statementId: row.id, period: row.period, pdfUrl: await statementPdfUrl(row) });

  const payout = await db.query.payouts.findFirst({
    where: and(eq(payouts.id, input.id), eq(payouts.storeId, storeId)),
  });
  if (!payout) throw new AppError(404, ErrorCode.NotFound, 'Statement not found');

  if (payout.statementUrl) {
    return ok({
      statementId: payout.id,
      payoutId: payout.id,
      period: formatPeriod(payout.cycleStart, payout.cycleEnd),
      pdfUrl: payout.statementUrl,
    });
  }

  const period = `${payout.cycleEnd.getUTCFullYear()}-${String(payout.cycleEnd.getUTCMonth() + 1).padStart(2, '0')}`;
  const monthly = await db.query.billingStatements.findFirst({
    where: and(eq(billingStatements.storeId, storeId), eq(billingStatements.period, period)),
  });
  if (!monthly) throw new AppError(409, ErrorCode.InvalidState, 'Statement PDF not yet rendered');
  return ok({
    statementId: monthly.id,
    payoutId: payout.id,
    period: monthly.period,
    pdfUrl: await statementPdfUrl(monthly),
  });
}

/** The netted statements already closed, newest first. */
export async function listStatements(input: { auth: Auth }) {
  const storeId = await getStoreId(input.auth.sub);
  const rows = await db.query.billingStatements.findMany({
    where: and(eq(billingStatements.storeId, storeId), isNotNull(billingStatements.statement)),
    orderBy: desc(billingStatements.period),
    limit: 36,
  });
  return ok(rows.map((r) => ({ id: r.id, period: r.period, closingPaise: Number(r.closingPaise), closedAt: r.closedAt?.toISOString() ?? null })));
}

/** One month: the snapshot taken at close, or the live figures while the month is still open. */
export async function getStatement(input: { auth: Auth; period: string }) {
  const storeId = await getStoreId(input.auth.sub);
  const row = await db.query.billingStatements.findFirst({
    where: and(eq(billingStatements.storeId, storeId), eq(billingStatements.period, input.period)),
  });
  if (row?.statement) return ok({ closed: true, statementId: row.id, statement: row.statement as RetailerStatement });
  return ok({ closed: false, statementId: null, statement: await buildRetailerStatement(db, { storeId, period: input.period }) });
}

/** TCS on the seller's GSTIN for a month, beside what was actually held back from the settlements of it. */
export async function getTcsStatement(input: { auth: Auth; period: string }) {
  const storeId = await getStoreId(input.auth.sub);
  const store = await db.query.retailerStores.findFirst({ where: eq(retailerStores.id, storeId) });
  if (!store) throw new AppError(404, ErrorCode.NotFound, 'Store not found');
  const rows = (await tcsByGstin(input.period)).filter((r) => r.gstin === store.gstin);
  const statement = await buildRetailerStatement(db, { storeId, period: input.period });
  return ok({
    period: input.period,
    gstin: store.gstin,
    rows,
    reportedPaise: rows.reduce((a, r) => a + r.tcsPaise, 0),
    withheldPaise: statement.totals.tcsPaise,
  });
}

/** TDS deducted from this seller in a financial-year quarter. */
export async function getTdsStatement(input: { auth: Auth; period: string }) {
  const storeId = await getStoreId(input.auth.sub);
  const rows = await tdsDeductions({ ...parseReturnPeriod(input.period), storeId });
  return ok({ period: input.period, rows, tdsPaise: rows.reduce((a, r) => a + r.tdsPaise, 0) });
}

