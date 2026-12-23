/**
 * §20 close-consumer workflow. Beyond flipping consumers.status='closed', this, in ONE transaction:
 *  - enqueues an accountDeletionRequests row honoring the platform retention window
 *    (default 30 days if `account_deletion_grace_days` config key is absent),
 *  - moves the whole wallet balance into a claimable walletPayouts row (a debit through the wallet
 *    choke-point, so the wallet and the payout reconcile and the money cannot be spent twice),
 *  - audits the closure,
 * then sends a compliance notification. Money that reaches the wallet later is moved by `sweepClosedWallets`.
 *
 * The actual PII scrub + escheat fire in a downstream worker that reads these tables.
 */
import { eq } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { accountDeletionRequests, consumers } from '@/db/schema/index.js';
import { recordAudit } from '@/shared/audit.js';
import { readConfigNumber } from '@/shared/config/read.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { adminActor } from '@/shared/ledger/actor.js';
import { notifyConsumer } from '@/shared/notify-consumer.js';
import { moveWalletToPayout } from '@/shared/wallet/closure.js';

const DEFAULT_GRACE_DAYS = 30;

export interface CloseResult {
  consumerId: string;
  status: string;
  deletionRequestId: string;
  scheduledFor: string;
  walletPayoutId: string | null;
  walletPayoutPaise: number;
}

export async function closeConsumerWithRetention(input: {
  consumerId: string;
  reason: string;
  adminId: string;
}): Promise<CloseResult> {
  const now = new Date();
  const deletionId = newId(IdPrefix.AccountDeletionRequest);

  const { scheduledFor, payout } = await db.transaction(async (tx) => {
    // The row lock makes two concurrent closes queue: the second sees 'closed' and is refused.
    const [consumer] = await tx
      .select({ id: consumers.id, status: consumers.status })
      .from(consumers)
      .where(eq(consumers.id, input.consumerId))
      .for('update');
    if (!consumer) throw new AppError(404, ErrorCode.NotFound, 'Consumer not found');
    if (consumer.status === 'closed') {
      throw new AppError(409, ErrorCode.InvalidState, 'Consumer account is already closed');
    }

    const graceDays = await readConfigNumber(tx, 'account_deletion_grace_days', DEFAULT_GRACE_DAYS);
    const scheduledFor = new Date(now.getTime() + graceDays * 24 * 60 * 60 * 1000);

    await tx.update(consumers).set({ status: 'closed' }).where(eq(consumers.id, input.consumerId));
    await tx.insert(accountDeletionRequests).values({
      id: deletionId,
      consumerId: input.consumerId,
      status: 'pending',
      requestedAt: now,
      scheduledFor,
      reason: input.reason,
    });
    const payout = await moveWalletToPayout(tx, {
      consumerId: input.consumerId,
      actor: adminActor(input.adminId),
      now,
    });
    await recordAudit(
      {
        actor: { kind: 'admin', sub: input.adminId },
        action: 'consumer.close',
        resourceKind: 'consumer',
        resourceId: input.consumerId,
        before: { status: consumer.status },
        after: { status: 'closed', walletPayoutId: payout?.payoutId ?? null, walletPayoutPaise: payout?.paise ?? 0 },
        note: input.reason,
      },
      { tx },
    );
    return { scheduledFor, payout };
  });

  await notifyConsumer({
    consumerId: input.consumerId,
    kind: 'compliance',
    title: 'Your account has been closed',
    body: `Reason: ${input.reason}. Scheduled deletion: ${scheduledFor.toISOString().slice(0, 10)}.`,
    payload: {
      deletionRequestId: deletionId,
      scheduledFor: scheduledFor.toISOString(),
      walletPayoutPaise: payout?.paise ?? 0,
      walletPayoutId: payout?.payoutId ?? null,
    },
  });

  return {
    consumerId: input.consumerId,
    status: 'closed',
    deletionRequestId: deletionId,
    scheduledFor: scheduledFor.toISOString(),
    walletPayoutId: payout?.payoutId ?? null,
    walletPayoutPaise: payout?.paise ?? 0,
  };
}
