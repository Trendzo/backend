/**
 * §18 — Payout cycle creation.
 *
 * `previewCycle` returns what a run would pay without writing anything.
 * `runCycle` claims every payable order up to the cut-off, writes the payout and its per-order
 * rows, binds the holds / adjustments / recoveries it consumed, and records the transition —
 * all in one transaction under a per-store lock. Two runs can therefore never claim the same
 * order (and `payout_orders.order_id` PRIMARY KEY is the backstop if that ever failed).
 */
import { enqueueCommissionInvoice } from './commission-invoice.js';
import { and, desc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import {
  bankAccounts,
  payoutAdjustments,
  payoutHolds,
  payoutOrders,
  payoutTransitions,
  payouts,
  postPayoutRecoveries,
  retailerStores,
} from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { newId } from '@/shared/ids.js';
import type { Executor } from '@/shared/db/executor.js';
import { findPayableOrderIds, readSettlementCutover } from './load.js';
import { findOwedOrderIds } from './reconstruct.js';
import { computeCycleAggregate, type CycleAggregate } from './payout-math.js';

export type RunCycleInput = {
  storeId: string;
  /** Pay everything closed up to this instant. It becomes the payout's cycle end. */
  cutoff: Date;
  bankAccountId: string;
  actor: { type: 'admin' | 'system'; id: string };
  /**
   * Pay exactly these orders instead of every payable order up to the cut-off.
   *   historical — closed before the cut-over, unclaimed, not in doubt: each must be on the owed list.
   *   early      — an early disbursement: each must be payable now (closed, unclaimed, post-cut-over).
   */
  only?: { kind: 'historical' | 'early'; orderIds: readonly string[] } | undefined;
  /**
   * Called inside the transaction once the real figures are known, before anything is written.
   * Throwing aborts the run. Used for approvals and audit that must commit with the payout.
   */
  gate?: ((tx: Executor, aggregate: CycleAggregate) => Promise<void>) | undefined;
  /** Called inside the transaction once the payout row exists (e.g. to link the request that caused it). */
  onCreated?: ((tx: Executor, created: { payoutId: string; aggregate: CycleAggregate }) => Promise<void>) | undefined;
};

export type RunCycleResult = {
  payoutId: string;
  aggregate: CycleAggregate;
  alreadyExisted: boolean;
};

/** A suspended store is not paid until the suspension is lifted; guest/onboarding stores have no real money. */
export const PAYABLE_STORE_STATUSES: readonly (typeof retailerStores.$inferSelect.status)[] = ['active', 'paused', 'terminated'];

/** Payout statuses that no longer hold their cycle slot or their claimed orders hostage. */
const SLOT_FREE_STATUSES = ['failed', 'superseded', 'cancelled'] as const;

export async function previewCycle(input: { storeId: string; cutoff: Date }): Promise<CycleAggregate> {
  return await computeCycleAggregate(db, input);
}

/** Serialises payout work for one store. Released at commit/rollback. */
export async function lockStorePayouts(
  tx: Pick<typeof db, 'execute'>,
  storeId: string,
): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`payout:${storeId}`}))`);
}

export async function runCycle(input: RunCycleInput): Promise<RunCycleResult> {
  return await db.transaction(async (tx) => {
    await lockStorePayouts(tx, input.storeId);

    // Idempotency: the same cut-off for the same store is the same payout.
    const [existing] = await tx
      .select({ id: payouts.id })
      .from(payouts)
      .where(
        and(
          eq(payouts.storeId, input.storeId),
          eq(payouts.cycleEnd, input.cutoff),
          notInArray(payouts.status, [...SLOT_FREE_STATUSES]),
        ),
      )
      .limit(1);
    if (existing) {
      return {
        payoutId: existing.id,
        aggregate: await computeCycleAggregate(tx, { storeId: input.storeId, cutoff: input.cutoff }),
        alreadyExisted: true,
      };
    }

    // Money only goes to a verified account of THIS store, and only for a store that may be paid.
    const [bank] = await tx
      .select({ id: bankAccounts.id, verifiedAt: bankAccounts.verifiedAt })
      .from(bankAccounts)
      .where(and(eq(bankAccounts.id, input.bankAccountId), eq(bankAccounts.storeId, input.storeId)))
      .limit(1);
    if (!bank) {
      throw new AppError(422, ErrorCode.ValidationError, 'Bank account does not belong to this store');
    }
    if (!bank.verifiedAt) {
      throw new AppError(409, ErrorCode.InvalidState, 'Bank account is not verified');
    }
    const [store] = await tx
      .select({ status: retailerStores.status })
      .from(retailerStores)
      .where(eq(retailerStores.id, input.storeId))
      .limit(1);
    if (!store || !PAYABLE_STORE_STATUSES.includes(store.status)) {
      throw new AppError(
        409,
        ErrorCode.InvalidState,
        `A ${store?.status ?? 'missing'} store cannot be paid; lift the restriction first`,
      );
    }

    // The cycle starts where the store's previous live cycle ended (or at the cut-over).
    const [previous] = await tx
      .select({ cycleEnd: payouts.cycleEnd })
      .from(payouts)
      .where(
        and(
          eq(payouts.storeId, input.storeId),
          sql`${payouts.calcVersion} >= 2`,
          notInArray(payouts.status, [...SLOT_FREE_STATUSES]),
        ),
      )
      .orderBy(desc(payouts.cycleEnd))
      .limit(1);
    const cycleStart = previous?.cycleEnd ?? (await readSettlementCutover(tx));
    if (input.cutoff.getTime() <= cycleStart.getTime()) {
      throw new AppError(
        409,
        ErrorCode.InvalidState,
        `Cut-off must be after the previous cycle end (${cycleStart.toISOString()})`,
      );
    }
    if (input.cutoff.getTime() > Date.now()) {
      throw new AppError(422, ErrorCode.ValidationError, 'Cut-off cannot be in the future');
    }

    if (input.only) {
      const { kind, orderIds } = input.only;
      const allowed = new Set(
        kind === 'historical'
          ? await findOwedOrderIds(tx, { storeId: input.storeId })
          : await findPayableOrderIds(tx, {
              storeId: input.storeId,
              cutoff: input.cutoff,
              cutover: await readSettlementCutover(tx),
            }),
      );
      const notAllowed = orderIds.filter((id) => !allowed.has(id));
      if (notAllowed.length > 0 || orderIds.length === 0) {
        throw new AppError(
          409,
          ErrorCode.InvalidState,
          notAllowed.length > 0
            ? kind === 'historical'
              ? `Not owed (already paid, in doubt, or not closed before the cut-over): ${notAllowed.join(', ')}`
              : `Not payable now (already paid or not closed): ${notAllowed.join(', ')}`
            : 'No orders given',
        );
      }
    }
    const aggregate = await computeCycleAggregate(tx, {
      storeId: input.storeId,
      cutoff: input.cutoff,
      orderIds: input.only?.orderIds,
    });
    await input.gate?.(tx, aggregate);

    const nothingToSettle =
      aggregate.orderCount === 0 &&
      aggregate.activeHoldIds.length === 0 &&
      aggregate.unattachedAdjustmentIds.length === 0 &&
      aggregate.recoveryIds.length === 0;
    if (nothingToSettle) {
      throw new AppError(409, ErrorCode.InvalidState, 'Nothing to settle for this store up to the cut-off');
    }

    // Nothing to wire (net 0): the cycle is settled on paper, no bank transfer is created.
    const noTransferDue = aggregate.netPaise === 0n;
    const now = new Date();
    const payoutId = newId('pyo');
    await tx.insert(payouts).values({
      id: payoutId,
      storeId: input.storeId,
      cycleStart,
      cycleEnd: input.cutoff,
      calcVersion: 2,
      grossPaise: aggregate.grossPaise,
      feesWithheldPaise: aggregate.feesWithheldPaise,
      returnedItemsPaise: aggregate.returnedItemsPaise,
      discountReimbursementPaise: aggregate.discountReimbursementPaise,
      storeCashHeldPaise: aggregate.storeCashHeldPaise,
      commissionPaise: aggregate.commissionPaise,
      commissionTaxPaise: aggregate.commissionTaxPaise,
      tcsPaise: aggregate.tcsPaise,
      tdsPaise: aggregate.tdsPaise,
      refundsHeldPaise: aggregate.refundsHeldPaise,
      disputeHoldPaise: aggregate.disputeHoldPaise,
      adjustmentsPaise: aggregate.adjustmentsPaise,
      disputeLiabilitiesPaise: aggregate.disputeLiabilitiesPaise,
      recoveriesPaise: aggregate.recoveriesPaise,
      carriedInPaise: aggregate.carriedInPaise,
      carriedForwardPaise: aggregate.carriedForwardPaise,
      netPaise: aggregate.netPaise,
      bankAccountId: input.bankAccountId,
      status: noTransferDue ? 'completed' : 'pending',
      completedAt: noTransferDue ? now : null,
    });

    // Nothing to wire: the payout is complete as it is created, so it is invoiced now.
    if (noTransferDue) await enqueueCommissionInvoice(tx, payoutId);

    if (aggregate.orders.length > 0) {
      await tx.insert(payoutOrders).values(
        aggregate.orders.map(({ orderId, settlement: s, tdsBase }) => ({
          orderId,
          payoutId,
          storeId: input.storeId,
          calcVersion: 2,
          grossPaise: BigInt(s.grossPaise),
          feesWithheldPaise: BigInt(s.feesWithheldPaise),
          returnedItemsPaise: BigInt(s.returnedItemsPaise),
          reimbursementPaise: BigInt(s.reimbursementPaise),
          storeCashHeldPaise: BigInt(s.storeCashHeldPaise),
          commissionPaise: BigInt(s.commissionPaise),
          commissionTaxPaise: BigInt(s.commissionTaxPaise),
          tcsPaise: BigInt(s.tcsPaise),
          tcsRateBpSnap: s.tcsRateBpSnap,
          tdsPaise: BigInt(s.tdsPaise),
          tdsRateBpSnap: s.tdsRateBpSnap,
          tdsBaseSnap: tdsBase,
          tdsBasePaise: BigInt(s.tdsBasePaise),
          refundsPaise: BigInt(s.refundsPaise),
          netPaise: BigInt(s.netPaise),
        })),
      );
    }

    if (aggregate.activeHoldIds.length > 0) {
      await tx.update(payoutHolds).set({ payoutId }).where(inArray(payoutHolds.id, aggregate.activeHoldIds));
    }
    if (aggregate.unattachedAdjustmentIds.length > 0) {
      await tx
        .update(payoutAdjustments)
        .set({ payoutId })
        .where(inArray(payoutAdjustments.id, aggregate.unattachedAdjustmentIds));
    }
    if (aggregate.recoveryIds.length > 0) {
      await tx
        .update(postPayoutRecoveries)
        .set({ payoutCycleId: payoutId, status: 'debited', settledAt: now })
        .where(inArray(postPayoutRecoveries.id, aggregate.recoveryIds));
    }

    // A shortfall is never lost: it is a debit waiting for the store's next cycle.
    if (aggregate.carriedForwardPaise > 0n) {
      await tx.insert(payoutAdjustments).values({
        id: newId('adj'),
        storeId: input.storeId,
        payoutId: null,
        direction: 'debit',
        kind: 'carry_forward',
        amountPaise: aggregate.carriedForwardPaise,
        reason: `Shortfall carried forward from payout ${payoutId}`,
        createdByAdminId: input.actor.type === 'admin' ? input.actor.id : null,
      });
    }

    await input.onCreated?.(tx, { payoutId, aggregate });

    await tx.insert(payoutTransitions).values({
      id: newId('pyt'),
      payoutId,
      fromStatus: null,
      toStatus: noTransferDue ? 'completed' : 'pending',
      actorType: input.actor.type,
      actorId: input.actor.id,
      reason: noTransferDue ? 'cycle_run_no_transfer_due' : 'cycle_run',
    });

    return { payoutId, aggregate, alreadyExisted: false };
  });
}
