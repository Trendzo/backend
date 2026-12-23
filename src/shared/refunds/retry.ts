/**
 * Admin retry of a pending refund leg (a successor raised by a failure, or a leg waiting on a rail).
 *
 *   wallet        — credited here, behind a compare-and-swap on the leg: the flip happens FIRST and
 *                   only the winner credits, so a double click (or two admins) credits once.
 *   original_tender — handed to the same executor the outbox uses (`settleTenderLeg`), which claims
 *                   the leg and looks the refund up before sending; the real outcome is returned.
 *
 * The outcome is reported as it is — `succeeded`, `processing` (the gateway has it, in flight),
 * `failed`, `indeterminate` (the gateway did not answer; the leg stays pending and can be retried).
 * It used to report `succeeded` unconditionally.
 */
import { and, eq, inArray } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { refundDisbursements } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { settleTenderLeg, type TenderLegOutcome } from '@/shared/refunds/tender-leg.js';
import { rollUpRefundStatus } from '@/shared/refunds/rollup.js';
import { applyWalletDelta } from '@/shared/wallet/apply-delta.js';
import { SYSTEM_ACTOR } from '@/shared/ledger/actor.js';
import type { ActorType } from '@/shared/orders/state-machine.js';
import type { Tx } from '@/shared/db/executor.js';

export type RetryOutcome = TenderLegOutcome | 'credited';

export async function retryDisbursement(
  database: typeof Db,
  input: { disbursementId: string; actor: { type: ActorType; id: string } },
): Promise<{ disbursementId: string; refundId: string; destination: string; outcome: RetryOutcome }> {
  const d = await database.query.refundDisbursements.findFirst({
    where: eq(refundDisbursements.id, input.disbursementId),
    with: { refund: { with: { order: true } } },
  });
  if (!d) throw new AppError(404, ErrorCode.DisbursementNotFound, 'Disbursement not found');
  if (d.status !== 'pending') {
    throw new AppError(409, ErrorCode.DisbursementAlreadyTerminal, `Cannot retry disbursement in '${d.status}' status`);
  }
  const base = { disbursementId: d.id, refundId: d.refundId, destination: d.destination };

  if (d.destination === 'wallet') {
    await database.transaction(async (tx: Tx) => {
      // Flip first: only the caller that moves the leg pending → succeeded may credit the wallet.
      const [won] = await tx
        .update(refundDisbursements)
        .set({ status: 'succeeded', settledAt: new Date() })
        .where(and(eq(refundDisbursements.id, d.id), inArray(refundDisbursements.status, ['pending'])))
        .returning({ id: refundDisbursements.id });
      if (!won) throw new AppError(409, ErrorCode.DisbursementAlreadyTerminal, 'Disbursement was already retried');
      await applyWalletDelta(tx, {
        consumerId: d.refund.order.consumerId,
        deltaPaise: d.amountPaise,
        kind: 'refund_credit',
        actor: SYSTEM_ACTOR,
        idempotencyKey: `disbursement:${d.id}:retry`,
        refOrderId: d.refund.orderId,
        refRefundId: d.refundId,
        note: `Refund retry ${d.id}`,
      });
      await rollUpRefundStatus(tx, d.refundId);
    });
    return { ...base, outcome: 'credited' };
  }

  if (d.destination === 'original_tender') {
    const outcome = await settleTenderLeg(database, d.id);
    if (outcome === 'failed') {
      throw new AppError(502, ErrorCode.PaymentFailed, 'Gateway refund failed — a new retry leg is waiting on the desk');
    }
    if (outcome === 'indeterminate') {
      throw new AppError(502, ErrorCode.PaymentFailed, 'The gateway did not answer — the refund was not sent twice; retry in a moment');
    }
    return { ...base, outcome };
  }

  // cash / manual_payout settle through the payout desk, not here.
  throw new AppError(409, ErrorCode.InvalidState, `A '${d.destination}' leg is settled on the payout desk`);
}
