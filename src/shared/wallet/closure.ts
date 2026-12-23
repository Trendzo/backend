/**
 * A closed account cannot spend its wallet, so whatever it holds becomes a claimable payout.
 *
 * `moveWalletToPayout` takes the whole balance out of the wallet through the wallet choke-point and puts
 * it into the account's one claimable (`pending_claim`) payout, in the caller's transaction. The debit
 * ledger row points at the payout, so the wallet and the payouts always reconcile. It is idempotent by
 * nature: with nothing left in the wallet it does nothing.
 *
 * Money that arrives after the close (a refund still in flight, an admin credit) is picked up the same way
 * by `sweepClosedWallets`, so a closed wallet never holds money.
 */
import { and, eq, gt, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { consumerWallets, consumers, walletPayouts } from '@/db/schema/index.js';
import { readConfigNumber } from '@/shared/config/read.js';
import type { Tx } from '@/shared/db/executor.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { type LedgerActor } from '@/shared/ledger/actor.js';
import { applyWalletDelta, flushWalletLedger } from './apply-delta.js';

export const WALLET_PAYOUT_CLAIM_DAYS_KEY = 'wallet_payout_claim_days';
export const DEFAULT_WALLET_PAYOUT_CLAIM_DAYS = 90;

export type WalletPayoutMove = { payoutId: string; paise: number };

export async function moveWalletToPayout(
  tx: Tx,
  input: { consumerId: string; actor: LedgerActor; now?: Date },
): Promise<WalletPayoutMove | null> {
  const movementId = newId(IdPrefix.WalletPayout);
  const movement = await applyWalletDelta(tx, {
    consumerId: input.consumerId,
    kind: 'debit',
    actor: input.actor,
    idempotencyKey: `closure:${movementId}:debit`,
    deferLedger: true,
    deltaPaise: (balancePaise) => -balancePaise,
    note: 'Balance moved to the closed account payout',
  });
  if (!movement) return null;
  const paise = -movement.appliedPaise;

  const claimDays = await readConfigNumber(tx, WALLET_PAYOUT_CLAIM_DAYS_KEY, DEFAULT_WALLET_PAYOUT_CLAIM_DAYS);
  const now = input.now ?? new Date();
  // A claimable payout already open for this account takes the extra money; otherwise a new one opens.
  const [payout] = await tx
    .insert(walletPayouts)
    .values({
      id: movementId,
      consumerId: input.consumerId,
      balancePaise: paise,
      status: 'pending_claim',
      claimWindowEndsAt: new Date(now.getTime() + claimDays * 24 * 60 * 60 * 1000),
    })
    .onConflictDoUpdate({
      target: walletPayouts.consumerId,
      targetWhere: sql`${walletPayouts.status} = 'pending_claim'`,
      set: { balancePaise: sql`${walletPayouts.balancePaise} + ${paise}` },
    })
    .returning({ id: walletPayouts.id });

  movement.ledger.refWalletPayoutId = payout!.id;
  await flushWalletLedger(tx, movement);
  return { payoutId: payout!.id, paise };
}

/**
 * Move whatever closed accounts still hold into their payouts. Runs from the leader-locked sweep: a refund
 * or credit that lands after an account closed would otherwise sit in a wallet its owner can no longer use.
 */
export async function sweepClosedWallets(): Promise<number> {
  const rows = await db
    .select({ consumerId: consumerWallets.consumerId })
    .from(consumerWallets)
    .innerJoin(consumers, eq(consumers.id, consumerWallets.consumerId))
    .where(and(eq(consumers.status, 'closed'), gt(consumerWallets.balancePaise, 0)))
    .limit(200);
  let moved = 0;
  for (const r of rows) {
    const done = await db.transaction((tx) => moveWalletToPayout(tx, { consumerId: r.consumerId, actor: { kind: 'system' } }));
    if (done) moved += 1;
  }
  return moved;
}
