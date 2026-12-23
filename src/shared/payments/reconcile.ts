/**
 * §15 PC1 — settlement ↔ our records reconciler.
 *
 * Input: a `payment_settlements` row with its entries — from an admin's file OR fetched from the
 * gateway's API (`reconcile-window.ts`); both arrive as the same entries, so there is one reconciler.
 * Output: every entry gets a `match_status`; each cross-side difference becomes a
 * `payment_recon_discrepancies` row for the admin queue; counters land on `summary`.
 *
 * What each entry kind is matched against:
 *   payment    our `payments` rows for the capture. A group checkout is ONE capture across several rows
 *              stamped `pay_x`, `pay_x#1`, … so rows are grouped by BASE ref and summed, plus any slice
 *              of the capture we orphaned and refunded (that money was captured too). Amount, currency
 *              and status are compared.
 *   refund     the refund leg (`refund_disbursements.gateway_ref`) or orphan refund that carries the id.
 *   chargeback always surfaces: money was taken back and a human must answer the dispute.
 *
 * Reverse pass: a capture of ours that the gateway never listed (only real gateway refs — COD, counter,
 * wallet and cash rows have no gateway payment and are never expected), and, when the source lists
 * refunds, a gateway refund of ours that it never listed.
 *
 * The whole run is ONE transaction under a lock on the settlement, so a failure leaves the previous
 * result intact and two concurrent runs cannot interleave their delete-then-insert.
 */
import { and, eq, gte, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import {
  gatewayCaptureOrphans,
  payments,
  paymentReconDiscrepancies,
  paymentSettlementEntries,
  paymentSettlements,
  refundDisbursements,
} from '@/db/schema/index.js';
import { inTransaction, type DbOrTx } from '@/shared/db/executor.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { isRazorpayPaymentRef } from '@/shared/payments/razorpay.js';

export type ReconcileSummary = {
  totalEntries: number;
  matched: number;
  amountMismatch: number;
  currencyMismatch: number;
  missingInCapture: number;
  missingInSettlement: number;
  statusMismatch: number;
  duplicate: number;
  chargebacks: number;
  totalAmountPaise: number;
  feePaise: number;
  taxPaise: number;
};

type Entry = typeof paymentSettlementEntries.$inferSelect;
type Discrepancy = typeof paymentReconDiscrepancies.$inferInsert;
type MatchStatus = Entry['matchStatus'];

const baseRef = (ref: string) => ref.split('#')[0]!;

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const bucket = out.get(k);
    if (bucket) bucket.push(item);
    else out.set(k, [item]);
  }
  return out;
}
const CURRENCY = 'INR';

export async function reconcileSettlement(exec: DbOrTx, settlementId: string): Promise<ReconcileSummary> {
  return inTransaction(exec, async (tx) => {
    const [settlement] = await tx
      .select()
      .from(paymentSettlements)
      .where(eq(paymentSettlements.id, settlementId))
      .for('update');
    if (!settlement) throw new Error(`Settlement ${settlementId} not found`);

    const entries = await tx
      .select()
      .from(paymentSettlementEntries)
      .where(eq(paymentSettlementEntries.settlementId, settlementId));
    const payEntries = entries.filter((e) => e.kind === 'payment');
    const refundEntries = entries.filter((e) => e.kind === 'refund');
    const chargebackEntries = entries.filter((e) => e.kind === 'chargeback');

    const summary: ReconcileSummary = {
      totalEntries: entries.length,
      matched: 0,
      amountMismatch: 0,
      currencyMismatch: 0,
      missingInCapture: 0,
      missingInSettlement: 0,
      statusMismatch: 0,
      duplicate: 0,
      chargebacks: 0,
      totalAmountPaise: payEntries.reduce((acc, e) => acc + e.amountPaise, 0),
      feePaise: entries.reduce((acc, e) => acc + e.feePaise, 0),
      taxPaise: entries.reduce((acc, e) => acc + e.taxPaise, 0),
    };

    // The same gateway line listed by ANOTHER settlement from the same source (overlapping windows).
    const refs = [...new Set(entries.map((e) => e.gatewayRef))];
    const dupRows = refs.length
      ? await tx
          .select({ gatewayRef: paymentSettlementEntries.gatewayRef })
          .from(paymentSettlementEntries)
          .innerJoin(paymentSettlements, eq(paymentSettlements.id, paymentSettlementEntries.settlementId))
          .where(
            and(
              inArray(paymentSettlementEntries.gatewayRef, refs),
              ne(paymentSettlementEntries.settlementId, settlementId),
              eq(paymentSettlements.source, settlement.source),
            ),
          )
      : [];
    const duplicateRefs = new Set(dupRows.map((r) => r.gatewayRef));

    // Only OPEN discrepancies are replaced; a resolved one is history.
    await tx
      .delete(paymentReconDiscrepancies)
      .where(and(eq(paymentReconDiscrepancies.settlementId, settlementId), isNull(paymentReconDiscrepancies.resolvedAt)));

    const discrepancies: Discrepancy[] = [];
    const outcomes = new Map<string, { status: MatchStatus; paymentId: string | null }>();
    const flag = (d: Omit<Discrepancy, 'id' | 'settlementId'>) =>
      discrepancies.push({ id: newId(IdPrefix.PaymentReconDiscrepancy), settlementId, ...d });

    /* ── payments ─────────────────────────────────────────────────────────── */
    const payRefs = [...new Set(payEntries.map((e) => baseRef(e.gatewayRef)))];
    const ourRows = payRefs.length
      ? await tx
          .select()
          .from(payments)
          .where(inArray(sql<string>`split_part(${payments.gatewayRef}, '#', 1)`, payRefs))
      : [];
    const ourOrphans = payRefs.length
      ? await tx.select().from(gatewayCaptureOrphans).where(inArray(gatewayCaptureOrphans.gatewayPaymentId, payRefs))
      : [];
    const rowsByBase = groupBy(ourRows, (p) => baseRef(p.gatewayRef!));
    const orphansByBase = groupBy(ourOrphans, (o) => o.gatewayPaymentId);

    for (const entry of payEntries) {
      const base = baseRef(entry.gatewayRef);
      const rows = rowsByBase.get(base) ?? [];
      const orphans = orphansByBase.get(base) ?? [];
      const first = rows[0] ?? null;

      if (duplicateRefs.has(entry.gatewayRef)) {
        summary.duplicate += 1;
        outcomes.set(entry.id, { status: 'duplicate', paymentId: first?.id ?? null });
        flag({ entryId: entry.id, paymentId: first?.id ?? null, kind: 'duplicate', details: { gatewayRef: entry.gatewayRef } });
        continue;
      }
      if (rows.length === 0 && orphans.length === 0) {
        summary.missingInCapture += 1;
        outcomes.set(entry.id, { status: 'missing_in_capture', paymentId: null });
        flag({
          entryId: entry.id,
          paymentId: null,
          kind: 'missing_in_capture',
          details: { gatewayRef: entry.gatewayRef, amountPaise: entry.amountPaise },
        });
        continue;
      }
      if (entry.currency !== CURRENCY) {
        summary.currencyMismatch += 1;
        outcomes.set(entry.id, { status: 'currency_mismatch', paymentId: first?.id ?? null });
        flag({
          entryId: entry.id,
          paymentId: first?.id ?? null,
          kind: 'currency_mismatch',
          details: { gatewayRef: entry.gatewayRef, settledCurrency: entry.currency, expected: CURRENCY },
        });
        continue;
      }

      const succeeded = rows.filter((r) => r.status === 'succeeded');
      const succeededPaise = succeeded.reduce((s, r) => s + r.amountPaise, 0);
      const orphanedPaise = orphans.reduce((s, o) => s + o.amountPaise, 0);
      const ourPaise = succeededPaise + orphanedPaise;

      if (ourPaise !== entry.amountPaise) {
        // Capture we never recorded as succeeded (`pending`/`failed` rows) differs from the file by
        // exactly their amount: that is a status problem, not an arithmetic one.
        const unsettledPaise = rows.filter((r) => r.status !== 'succeeded').reduce((s, r) => s + r.amountPaise, 0);
        const isStatus = succeeded.length < rows.length && ourPaise + unsettledPaise === entry.amountPaise;
        if (isStatus) {
          summary.statusMismatch += 1;
          outcomes.set(entry.id, { status: 'status_mismatch', paymentId: first?.id ?? null });
          flag({
            entryId: entry.id,
            paymentId: first?.id ?? null,
            kind: 'status_mismatch',
            details: {
              gatewayRef: entry.gatewayRef,
              capturedStatuses: rows.map((r) => r.status),
              settlementExpects: 'succeeded',
            },
          });
        } else {
          summary.amountMismatch += 1;
          outcomes.set(entry.id, { status: 'amount_mismatch', paymentId: first?.id ?? null });
          flag({
            entryId: entry.id,
            paymentId: first?.id ?? null,
            kind: 'amount_mismatch',
            details: {
              gatewayRef: entry.gatewayRef,
              capturedPaise: succeededPaise,
              orphanedPaise,
              settledPaise: entry.amountPaise,
              deltaPaise: entry.amountPaise - ourPaise,
            },
          });
        }
        continue;
      }
      if (succeeded.length === 0 && orphans.length === 0) {
        summary.statusMismatch += 1;
        outcomes.set(entry.id, { status: 'status_mismatch', paymentId: first?.id ?? null });
        flag({
          entryId: entry.id,
          paymentId: first?.id ?? null,
          kind: 'status_mismatch',
          details: { gatewayRef: entry.gatewayRef, capturedStatuses: rows.map((r) => r.status), settlementExpects: 'succeeded' },
        });
        continue;
      }
      summary.matched += 1;
      outcomes.set(entry.id, { status: 'matched', paymentId: first?.id ?? null });
    }

    /* ── refunds ──────────────────────────────────────────────────────────── */
    const refundRefs = refundEntries.map((e) => e.gatewayRef);
    const legs = refundRefs.length
      ? await tx.select().from(refundDisbursements).where(inArray(refundDisbursements.gatewayRef, refundRefs))
      : [];
    const orphanRefunds = refundRefs.length
      ? await tx.select().from(gatewayCaptureOrphans).where(inArray(gatewayCaptureOrphans.gatewayRefundRef, refundRefs))
      : [];
    const legByRef = new Map(legs.map((l) => [l.gatewayRef!, l]));
    const orphanByRef = new Map(orphanRefunds.map((o) => [o.gatewayRefundRef!, o]));

    for (const entry of refundEntries) {
      const leg = legByRef.get(entry.gatewayRef);
      const orphan = orphanByRef.get(entry.gatewayRef);
      if (duplicateRefs.has(entry.gatewayRef)) {
        summary.duplicate += 1;
        outcomes.set(entry.id, { status: 'duplicate', paymentId: null });
        flag({ entryId: entry.id, paymentId: null, kind: 'duplicate', details: { gatewayRef: entry.gatewayRef, entryKind: 'refund' } });
        continue;
      }
      if (!leg && !orphan) {
        summary.missingInCapture += 1;
        outcomes.set(entry.id, { status: 'missing_in_capture', paymentId: null });
        flag({
          entryId: entry.id,
          paymentId: null,
          kind: 'missing_in_capture',
          details: { gatewayRef: entry.gatewayRef, entryKind: 'refund', amountPaise: entry.amountPaise },
        });
        continue;
      }
      const ourPaise = (leg ?? orphan)!.amountPaise;
      const ourStatus = leg ? leg.status : orphan!.status;
      const paymentId = leg?.sourcePaymentId ?? null;
      if (entry.currency !== CURRENCY) {
        summary.currencyMismatch += 1;
        outcomes.set(entry.id, { status: 'currency_mismatch', paymentId });
        flag({ entryId: entry.id, paymentId, kind: 'currency_mismatch', details: { gatewayRef: entry.gatewayRef, entryKind: 'refund', settledCurrency: entry.currency } });
      } else if (ourPaise !== entry.amountPaise) {
        summary.amountMismatch += 1;
        outcomes.set(entry.id, { status: 'amount_mismatch', paymentId });
        flag({
          entryId: entry.id,
          paymentId,
          kind: 'amount_mismatch',
          details: { gatewayRef: entry.gatewayRef, entryKind: 'refund', ourPaise, settledPaise: entry.amountPaise },
        });
      } else if (ourStatus !== 'succeeded' && ourStatus !== 'refunded') {
        // The gateway says the money went back; our record says it did not. Not self-healed here:
        // a reconciler reports, it does not move money state.
        summary.statusMismatch += 1;
        outcomes.set(entry.id, { status: 'status_mismatch', paymentId });
        flag({
          entryId: entry.id,
          paymentId,
          kind: 'status_mismatch',
          details: { gatewayRef: entry.gatewayRef, entryKind: 'refund', ourStatus, settlementExpects: 'succeeded' },
        });
      } else {
        summary.matched += 1;
        outcomes.set(entry.id, { status: 'matched', paymentId });
      }
    }

    /* ── chargebacks ──────────────────────────────────────────────────────── */
    const disputedBases = [
      ...new Set(chargebackEntries.map((e) => (e.raw as { paymentId?: string } | null)?.paymentId).filter((x): x is string => !!x)),
    ];
    const disputedRows = disputedBases.length
      ? await tx.select().from(payments).where(inArray(sql<string>`split_part(${payments.gatewayRef}, '#', 1)`, disputedBases))
      : [];
    const disputedByBase = groupBy(disputedRows, (p) => baseRef(p.gatewayRef!));
    for (const entry of chargebackEntries) {
      const paymentRef = (entry.raw as { paymentId?: string } | null)?.paymentId ?? null;
      const rows = (paymentRef ? disputedByBase.get(paymentRef) : undefined) ?? [];
      summary.chargebacks += 1;
      outcomes.set(entry.id, { status: 'chargeback', paymentId: rows[0]?.id ?? null });
      flag({
        entryId: entry.id,
        paymentId: rows[0]?.id ?? null,
        kind: 'chargeback',
        details: {
          disputeId: entry.gatewayRef,
          paymentRef,
          amountPaise: entry.amountPaise,
          orderIds: rows.map((r) => r.orderId),
          ...(entry.raw ?? {}),
        },
      });
    }

    /* ── reverse pass ─────────────────────────────────────────────────────── */
    const listedPayments = new Set(payEntries.map((e) => baseRef(e.gatewayRef)));
    const cycleSucceeded = await tx
      .select()
      .from(payments)
      .where(and(eq(payments.status, 'succeeded'), gte(payments.settledAt, settlement.cycleStart), lt(payments.settledAt, settlement.cycleEnd)));
    // Only a real gateway capture is ever listed. Cash at the door, the counter and the wallet
    // have no gateway payment, so their absence is correct, not a discrepancy.
    const expectedCaptures = groupBy(
      cycleSucceeded.filter((p) => isRazorpayPaymentRef(p.gatewayRef)),
      (p) => baseRef(p.gatewayRef!),
    );
    // A capture is "missing" only if NO settlement from this gateway lists it. The API window follows the
    // gateway's creation time while this pass follows our settlement time, so a capture at 23:59 that
    // settles at 00:01 is listed on day N and falls in day N+1's window here; that is not a gap.
    const listedElsewhere = await listedByAnySettlement(tx, settlement.gatewayName, 'payment', [...expectedCaptures.keys()]);
    for (const [base, rows] of expectedCaptures) {
      if (listedPayments.has(base) || listedElsewhere.has(base)) continue;
      summary.missingInSettlement += 1;
      flag({
        entryId: null,
        paymentId: rows[0]!.id,
        kind: 'missing_in_settlement',
        details: {
          gatewayRef: base,
          amountPaise: rows.reduce((s, r) => s + r.amountPaise, 0),
          orderIds: rows.map((r) => r.orderId),
        },
      });
    }

    // Refunds are expected only from a source that lists them (the API; a payments-only file would
    // otherwise report every refund we ever made as missing).
    if (settlement.source === 'api' || refundEntries.length > 0) {
      const listedRefunds = new Set(refundEntries.map((e) => e.gatewayRef));
      const cycleLegs = await tx
        .select()
        .from(refundDisbursements)
        .where(
          and(
            eq(refundDisbursements.destination, 'original_tender'),
            eq(refundDisbursements.status, 'succeeded'),
            sql`${refundDisbursements.gatewayRef} LIKE 'rfnd\\_%'`,
            gte(refundDisbursements.settledAt, settlement.cycleStart),
            lt(refundDisbursements.settledAt, settlement.cycleEnd),
          ),
        );
      const refundsElsewhere = await listedByAnySettlement(
        tx,
        settlement.gatewayName,
        'refund',
        cycleLegs.map((l) => l.gatewayRef!),
      );
      for (const leg of cycleLegs) {
        if (listedRefunds.has(leg.gatewayRef!) || refundsElsewhere.has(leg.gatewayRef!)) continue;
        summary.missingInSettlement += 1;
        flag({
          entryId: null,
          paymentId: leg.sourcePaymentId,
          kind: 'missing_in_settlement',
          details: { gatewayRef: leg.gatewayRef, entryKind: 'refund', amountPaise: leg.amountPaise, refundId: leg.refundId },
        });
      }
    }

    for (const [entryId, o] of outcomes) {
      await tx
        .update(paymentSettlementEntries)
        .set({ matchStatus: o.status, matchedPaymentId: o.paymentId })
        .where(eq(paymentSettlementEntries.id, entryId));
    }
    if (discrepancies.length > 0) await tx.insert(paymentReconDiscrepancies).values(discrepancies);

    const clean = summary.matched === summary.totalEntries && summary.missingInSettlement === 0;
    await tx
      .update(paymentSettlements)
      .set({
        summary: summary as unknown as Record<string, number>,
        status: clean ? 'reconciled' : 'partial',
        reconciledAt: new Date(),
      })
      .where(eq(paymentSettlements.id, settlementId));

    return summary;
  });
}

/** Which of `refs` does ANY settlement from this gateway list as an entry of `kind`? */
async function listedByAnySettlement(
  tx: DbOrTx,
  gatewayName: string,
  kind: 'payment' | 'refund',
  refs: string[],
): Promise<Set<string>> {
  if (refs.length === 0) return new Set();
  const rows = await tx
    .selectDistinct({ ref: paymentSettlementEntries.gatewayRef })
    .from(paymentSettlementEntries)
    .innerJoin(paymentSettlements, eq(paymentSettlements.id, paymentSettlementEntries.settlementId))
    .where(
      and(
        eq(paymentSettlements.gatewayName, gatewayName),
        eq(paymentSettlementEntries.kind, kind),
        inArray(paymentSettlementEntries.gatewayRef, refs),
      ),
    );
  return new Set(rows.map((r) => r.ref));
}
