/**
 * Who moved the money, recorded on every wallet and loyalty ledger row.
 *
 * `system` is code acting on its own (order placement, refund, delivery hook); `admin` and
 * `consumer` carry the account id. `legacy` exists only for rows written before the column did
 * and is never accepted from code.
 */
export type LedgerActor =
  | { kind: 'system' }
  | { kind: 'admin'; id: string }
  | { kind: 'consumer'; id: string };

export const SYSTEM_ACTOR: LedgerActor = { kind: 'system' };

export const adminActor = (id: string): LedgerActor => ({ kind: 'admin', id });
export const consumerActor = (id: string): LedgerActor => ({ kind: 'consumer', id });

/** The two ledger columns an actor is stored in. */
export function actorColumns(actor: LedgerActor): { actorKind: string; actorId: string | null } {
  return { actorKind: actor.kind, actorId: actor.kind === 'system' ? null : actor.id };
}
