/**
 * Post-payout recoveries: money that went back to the customer AFTER the order was paid to the
 * retailer is debited from the retailer's next payout.
 *
 * The amount is the difference between what the payout paid for the order (`payout_orders.net`)
 * and what the order settles to now (`computeOrderSettlement`, which sees the new refund), less
 * what was already recovered or already charged to the store through a dispute decision. Using
 * the same formula as the payout means a recovery can never exceed what the refund really cost
 * the retailer, and running this twice for one refund is a no-op.
 */
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import {
  customerIssues,
  orderItems,
  payoutAdjustments,
  payoutOrders,
  postPayoutRecoveries,
  refunds,
  returns,
} from '@/db/schema/index.js';
import type { Executor } from '@/shared/db/executor.js';
import { newId } from '@/shared/ids.js';
import { loadSettlementOrders, readSettlementRules } from './load.js';
import { computeOrderSettlement } from './order-settlement.js';

export async function planRecoveryForRefund(
  exec: Executor,
  refundId: string,
): Promise<{ recoveryId: string | null; debitPaise: number }> {
  const [refund] = await exec.select().from(refunds).where(eq(refunds.id, refundId)).limit(1);
  if (!refund || refund.status !== 'succeeded') return { recoveryId: null, debitPaise: 0 };
  const orderId = refund.orderId;

  // Serialise per order so two roll-ups of the same refund cannot both plan the same debit.
  await exec.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`recovery:${orderId}`}))`);

  const [claim] = await exec.select().from(payoutOrders).where(eq(payoutOrders.orderId, orderId)).limit(1);
  if (!claim) return { recoveryId: null, debitPaise: 0 }; // not paid yet: the payout will see the refund

  const [planned] = await exec
    .select({ total: sql<string>`coalesce(sum(${postPayoutRecoveries.plannedDebitPaise}), 0)` })
    .from(postPayoutRecoveries)
    .where(
      and(eq(postPayoutRecoveries.orderId, orderId), inArray(postPayoutRecoveries.status, ['planned', 'debited', 'cancelled'])),
    );
  const alreadyPlanned = Number(planned?.total ?? 0);

  let owed: number;
  if (claim.calcVersion >= 2) {
    const [loaded] = await loadSettlementOrders(exec, [orderId]);
    if (!loaded) return { recoveryId: null, debitPaise: 0 };
    const fresh = computeOrderSettlement(loaded.order, await readSettlementRules(exec));
    owed = Number(claim.netPaise) - fresh.netPaise;
  } else {
    // A legacy payout paid the whole grand total and its per-order figures are unknown:
    // everything refunded since comes back.
    owed = refund.totalRefundPaise;
  }

  // Money already taken from the store for this order through a dispute decision.
  const issueRows = await exec
    .select({ id: customerIssues.id })
    .from(customerIssues)
    .where(
      or(
        eq(customerIssues.orderId, orderId),
        inArray(
          customerIssues.returnId,
          exec
            .select({ id: returns.id })
            .from(returns)
            .innerJoin(orderItems, eq(orderItems.id, returns.orderItemId))
            .where(eq(orderItems.orderId, orderId)),
        ),
      ),
    );
  let charged = 0;
  if (issueRows.length > 0) {
    const [c] = await exec
      .select({ total: sql<string>`coalesce(sum(${payoutAdjustments.amountPaise}), 0)` })
      .from(payoutAdjustments)
      .where(
        and(
          inArray(payoutAdjustments.sourceIssueId, issueRows.map((i) => i.id)),
          eq(payoutAdjustments.kind, 'dispute_liability'),
          eq(payoutAdjustments.direction, 'debit'),
        ),
      );
    charged = Number(c?.total ?? 0);
  }

  const debit = owed - alreadyPlanned - charged;
  if (debit <= 0) return { recoveryId: null, debitPaise: 0 };

  const id = newId('prc');
  await exec.insert(postPayoutRecoveries).values({
    id,
    refundId,
    orderId,
    storeId: claim.storeId,
    refundedPaise: refund.totalRefundPaise,
    plannedDebitPaise: debit,
    reason: `Refund ${refundId} after the order was paid in payout ${claim.payoutId}`,
    scheduledFor: new Date(),
  });
  return { recoveryId: id, debitPaise: debit };
}
