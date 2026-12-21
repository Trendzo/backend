/**
 * Settle a refund disbursement that is not a wallet credit.
 *
 * The rail was already chosen when the row was written (`resolveTenderDestination`),
 * so this function only executes it. That inversion is the fix for the COD bug: there
 * is no longer a fall-through branch that fabricates a success for anything the
 * gateway cannot handle.
 *
 *   original_tender — a real gateway refund
 *   manual_payout   — left PENDING on the admin payout desk. Never auto-completed.
 *   cash / wallet   — not settled here; reaching this function with one is a bug
 *
 * Call AFTER the refund tx commits (network out of the transaction); the disbursement
 * row must exist in 'pending'.
 */
import { eq } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { refundDisbursements } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { notifyAllAdmins } from '@/shared/notify-admins.js';
import { getGateway } from '@/shared/payments/gateway.js';
import { isRazorpayPaymentRef } from '@/shared/payments/razorpay.js';
import { rollUpRefundStatus } from '@/shared/refunds/rollup.js';

export type TenderSettleOutcome = 'succeeded' | 'failed' | 'pending';

export async function settleTenderDisbursement(
  database: typeof Db,
  input: {
    refundId: string;
    disbursementId: string;
    amountPaise: number;
    sourceGatewayRef: string | null;
    /** Defaults to the historical rail so existing callers keep working. */
    destination?: 'original_tender' | 'manual_payout' | 'cash' | 'wallet';
  },
): Promise<TenderSettleOutcome> {
  const destination = input.destination ?? 'original_tender';

  if (destination === 'wallet' || destination === 'cash') {
    throw new AppError(
      500,
      ErrorCode.InternalError,
      `A '${destination}' disbursement is settled by its own path, not by the tender settler`,
    );
  }

  if (destination === 'manual_payout') {
    // Deliberately touches nothing: the leg stays 'pending' until a human moves real
    // money and records the reference. This is the branch that used to lie.
    await rollUpRefundStatus(database, input.refundId);
    await notifyAllAdmins({
      kind: 'system',
      title: 'Manual payout needed',
      body: `Refund ${input.refundId}: ₹${(input.amountPaise / 100).toFixed(2)} has no automatic rail and is waiting on the payout desk.`,
      deepLink: '/admin/refunds/payout-desk',
      payload: { refundId: input.refundId, disbursementId: input.disbursementId },
    }).catch(() => undefined);
    return 'pending';
  }

  // The rail was decided when the row was written; an `original_tender` leg without a real
  // gateway payment behind it is a bug, never something to paper over with a made-up success.
  if (!isRazorpayPaymentRef(input.sourceGatewayRef)) {
    throw new AppError(
      500,
      ErrorCode.InternalError,
      `Disbursement ${input.disbursementId} has no refundable gateway payment (source ref ${input.sourceGatewayRef ?? 'none'})`,
    );
  }
  const result = await getGateway().refund({
    key: input.disbursementId,
    sourceGatewayRef: input.sourceGatewayRef!,
    amountPaise: input.amountPaise,
  });
  if (result.status === 'accepted') {
    await database
      .update(refundDisbursements)
      .set({ status: 'succeeded', gatewayRef: result.gatewayRef, settledAt: result.acceptedAt })
      .where(eq(refundDisbursements.id, input.disbursementId));
    await rollUpRefundStatus(database, input.refundId);
    return 'succeeded';
  }
  if (result.status === 'transient') return 'pending';
  await database
    .update(refundDisbursements)
    .set({ status: 'failed' })
    .where(eq(refundDisbursements.id, input.disbursementId));
  await rollUpRefundStatus(database, input.refundId);
  await notifyAllAdmins({
    kind: 'system',
    title: 'Gateway refund failed — needs retry',
    body: `Refund ${input.refundId}: ${result.failureMessage}`,
    payload: { refundId: input.refundId, disbursementId: input.disbursementId },
  }).catch(() => undefined);
  return 'failed';
}
