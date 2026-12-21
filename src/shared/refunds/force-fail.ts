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
import { getGateway } from '@/shared/payments/gateway.js';
import { failTenderLeg } from '@/shared/refunds/tender-leg.js';
import type { ActorType } from '@/shared/orders/state-machine.js';
import type { Tx } from '@/shared/db/executor.js';

export type ForceFailInput = {
  disbursementId: string;
  reason: string;
  actor: { type: ActorType; id: string };
  /** The caller is the gateway's own failure webhook, which is its own proof. */
  gatewayConfirmed?: boolean;
};

export type ForceFailResult = {
  disbursementId: string;
  refundId: string;
  retryDisbursementId: string;
};

/**
 * Does the gateway itself say this leg's refund failed? Asked BEFORE the transaction (network out
 * of the transaction). Returns true only on a positive confirmation.
 */
async function gatewayConfirmsBounce(gatewayRef: string | null): Promise<boolean> {
  if (!gatewayRef) return false;
  const refund = await getGateway().fetchRefund(gatewayRef);
  return refund?.status === 'failed';
}

/** Run inside the caller's transaction (so an audit row can commit with it). */
export async function forceFailDisbursementTx(
  tx: Tx,
  input: ForceFailInput & { gatewayConfirmed: boolean },
): Promise<ForceFailResult> {
  const r = await failTenderLeg(tx, {
    disbursementId: input.disbursementId,
    reason: input.reason,
    actor: input.actor,
    gatewayConfirmed: input.gatewayConfirmed,
  });
  return { disbursementId: input.disbursementId, refundId: r.refundId, retryDisbursementId: r.retryDisbursementId };
}

/** Resolve whether this force-fail has the gateway's backing. Network call; run before the tx. */
export async function resolveGatewayConfirmation(database: typeof Db, input: ForceFailInput): Promise<boolean> {
  if (input.gatewayConfirmed) return true;
  const d = await database.query.refundDisbursements.findFirst({
    where: eq(refundDisbursements.id, input.disbursementId),
    columns: { status: true, destination: true, gatewayRef: true },
  });
  if (!d) throw new AppError(404, ErrorCode.DisbursementNotFound, 'Disbursement not found');
  if (d.status === 'succeeded' && d.destination === 'original_tender') {
    return gatewayConfirmsBounce(d.gatewayRef);
  }
  return false;
}

export async function forceFailDisbursement(database: typeof Db, input: ForceFailInput): Promise<ForceFailResult> {
  const gatewayConfirmed = await resolveGatewayConfirmation(database, input);
  return database.transaction((tx) => forceFailDisbursementTx(tx, { ...input, gatewayConfirmed }));
}
