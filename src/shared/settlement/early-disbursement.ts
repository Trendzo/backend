/**
 * Early disbursement: pay a store part of what it is already owed before the regular cycle.
 *
 * A request carries an amount (a cap). Execution pays WHOLE closed orders, oldest first, while
 * their combined net stays within the cap — never an arbitrary slice of an order, so every
 * paid rupee is traceable to `payout_orders` and the regular cycle later picks up exactly the
 * orders that were not taken. The orders the early payout claims are protected from a second
 * claim by the same primary key as any other payout.
 */
import { and, eq } from 'drizzle-orm';
import { bankAccounts } from '@/db/schema/index.js';
import type { Executor } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { findPayableOrderIds, readSettlementCutover } from './load.js';
import { settleOrders } from './payout-math.js';

export async function selectOrdersWithinAmount(
  exec: Executor,
  input: { storeId: string; cutoff: Date; amountPaise: number },
): Promise<{ orderIds: string[]; netPaise: bigint }> {
  const ids = await findPayableOrderIds(exec, {
    storeId: input.storeId,
    cutoff: input.cutoff,
    cutover: await readSettlementCutover(exec),
  });
  const lines = await settleOrders(exec, { storeId: input.storeId, orderIds: ids, at: input.cutoff });
  const cap = BigInt(input.amountPaise);
  const orderIds: string[] = [];
  let total = 0n;
  for (const line of lines) {
    const next = total + BigInt(line.settlement.netPaise);
    if (next > cap) break; // oldest first: never skip an older order to fit a newer one
    orderIds.push(line.orderId);
    total = next;
  }
  if (orderIds.length === 0) {
    throw new AppError(
      409,
      ErrorCode.InvalidState,
      'No closed order fits within the requested amount; the oldest payable order is larger than the request',
    );
  }
  return { orderIds, netPaise: total };
}

/** The account early payouts go to: the store's default, and it must be verified. */
export async function defaultVerifiedBankAccountId(exec: Executor, storeId: string): Promise<string> {
  const [bank] = await exec
    .select({ id: bankAccounts.id, verifiedAt: bankAccounts.verifiedAt })
    .from(bankAccounts)
    .where(and(eq(bankAccounts.storeId, storeId), eq(bankAccounts.isDefault, true)))
    .limit(1);
  if (!bank) throw new AppError(409, ErrorCode.InvalidState, 'The store has no default bank account');
  if (!bank.verifiedAt) throw new AppError(409, ErrorCode.InvalidState, 'The default bank account is not verified');
  return bank.id;
}
