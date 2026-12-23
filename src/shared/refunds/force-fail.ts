/**
 * Force-fail a refund leg and chain a retryable successor. A thin, guarded entry point over
 * `failTenderLeg` (tender-leg.ts), which every failure path shares:
 *
 *   - the gateway's `refund.failed` webhook           → `gatewayConfirmed: true`
 *   - an admin on the retry desk                      → verified against the gateway first
 *
 * An admin may NOT fail a gateway leg that already succeeded on their say-so: the successor would
 * send the same money a second time. For a succeeded gateway leg the gateway is asked; only if it
 * confirms the refund is `failed` does the leg fail. Pending / processing legs (a stuck attempt the
 * admin has verified at the gateway) and wallet legs (reversed in the same transaction) may be failed.
 */
import { eq } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { refundDisbursements } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { probeGatewayRefund } from '@/shared/payments/gateway-refund.js';
import { failTenderLeg, legClaimIsFresh, legMayHaveReachedGateway } from '@/shared/refunds/tender-leg.js';
import type { ActorType } from '@/shared/orders/state-machine.js';
import type { Tx } from '@/shared/db/executor.js';

export type ForceFailInput = {
  disbursementId: string;
  reason: string;
  actor: { type: ActorType; id: string };
  /** The caller is the gateway's own failure webhook, which is its own proof. */
  gatewayConfirmed?: boolean;
};

/**
 * What the gateway was asked about: the leg as it stood when it was probed. Handed to the transaction
 * so a decision taken on "nothing there" is void if the leg moved (an executor began a send) since.
 */
export type LegObservation = { status: string; attempts: number };

export type GatewayConfirmation = { gatewayConfirmed: boolean; observed: LegObservation };

export type ForceFailResult = {
  disbursementId: string;
  refundId: string;
  retryDisbursementId: string;
};

/** Run inside the caller's transaction (so an audit row can commit with it). */
export async function forceFailDisbursementTx(
  tx: Tx,
  input: ForceFailInput & GatewayConfirmation,
): Promise<ForceFailResult> {
  const r = await failTenderLeg(tx, {
    disbursementId: input.disbursementId,
    reason: input.reason,
    actor: input.actor,
    gatewayConfirmed: input.gatewayConfirmed,
    observed: input.observed,
  });
  return { disbursementId: input.disbursementId, refundId: r.refundId, retryDisbursementId: r.retryDisbursementId };
}

/**
 * Resolve whether this force-fail has the gateway's backing. Network call; run before the tx.
 *
 * A leg the gateway may be holding (succeeded, in flight, or ever sent) is failed only if the gateway
 * says its refund FAILED or does not exist. A refund that exists and has not failed is not ours to
 * fail — the answer is `false` and `failTenderLeg` refuses with a 409. A leg whose send is happening
 * right now is refused outright. If the gateway cannot be asked, nothing is decided.
 */
export async function resolveGatewayConfirmation(database: typeof Db, input: ForceFailInput): Promise<GatewayConfirmation> {
  const d = await database.query.refundDisbursements.findFirst({
    where: eq(refundDisbursements.id, input.disbursementId),
    with: { sourcePayment: { columns: { gatewayRef: true } } },
  });
  if (!d) throw new AppError(404, ErrorCode.DisbursementNotFound, 'Disbursement not found');
  const observed = { status: d.status, attempts: d.attempts };
  if (input.gatewayConfirmed) return { gatewayConfirmed: true, observed };
  if (!legMayHaveReachedGateway(d)) return { gatewayConfirmed: false, observed };
  if (legClaimIsFresh(d)) {
    throw new AppError(409, ErrorCode.InvalidState, 'This refund is being sent to the gateway right now — try again in a few minutes');
  }
  const probe = await probeGatewayRefund({
    key: d.id,
    sourceGatewayRef: d.sourcePayment?.gatewayRef ?? null,
    gatewayRef: d.gatewayRef,
  });
  if (probe.kind === 'unreachable') {
    throw new AppError(502, ErrorCode.PaymentFailed, `Could not confirm with the gateway (${probe.message}) — nothing was changed`);
  }
  if (probe.kind === 'absent') return { gatewayConfirmed: true, observed };
  return { gatewayConfirmed: probe.refund.status === 'failed', observed };
}

export async function forceFailDisbursement(database: typeof Db, input: ForceFailInput): Promise<ForceFailResult> {
  const confirmation = await resolveGatewayConfirmation(database, input);
  return database.transaction((tx) => forceFailDisbursementTx(tx, { ...input, ...confirmation }));
}
