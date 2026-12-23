/**
 * §18 — Ops debit/credit adjustments. Each row is consumed by the next payout run for the store.
 *
 * Pass `{ tx }` from a money transaction so the adjustment commits or rolls back WITH the
 * decision that caused it (a dispute decision, a cash refund): an adjustment written on its own
 * connection can outlive the transaction that justified it, or be lost when that one fails.
 */
import { db } from '@/db/client.js';
import { payoutAdjustments } from '@/db/schema/index.js';
import type { Executor } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { newId } from '@/shared/ids.js';

export async function recordAdjustment(
  input: {
    storeId: string;
    direction: 'debit' | 'credit';
    amountPaise: number | bigint;
    reason: string;
    adminId: string;
    kind?: 'manual' | 'dispute_liability';
    sourceIssueId?: string;
  },
  opts: { tx?: Executor } = {},
): Promise<{ adjustmentId: string }> {
  const amount = typeof input.amountPaise === 'bigint' ? input.amountPaise : BigInt(input.amountPaise);
  if (amount <= 0n) {
    throw new AppError(422, ErrorCode.ValidationError, 'Adjustment amount must be greater than zero');
  }
  const id = newId('adj');
  await (opts.tx ?? db).insert(payoutAdjustments).values({
    id,
    storeId: input.storeId,
    direction: input.direction,
    kind: input.kind ?? 'manual',
    amountPaise: amount,
    reason: input.reason,
    sourceIssueId: input.sourceIssueId ?? null,
    createdByAdminId: input.adminId === 'system' ? null : input.adminId,
  });
  return { adjustmentId: id };
}
