/** Paid-in and paid-out: the one place a `drawer_movements` row is written. */
import { and, eq } from 'drizzle-orm';
import { drawerMovements } from '@/db/schema/index.js';
import type { Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { expectedCash, takeOpenDay } from './day-session.js';

export type DrawerReason = (typeof drawerMovements.$inferSelect)['reason'];

export type DrawerMovementInput = {
  storeId: string;
  actorId: string;
  direction: 'in' | 'out';
  amountPaise: number;
  reason: DrawerReason;
  refKind?: string | undefined;
  refId?: string | undefined;
  note?: string | undefined;
  /** Makes a retried request return the first movement. */
  clientKey?: string | undefined;
};

/**
 * Move cash on today's open day. The session is locked exclusively from the start, so two payouts (or a payout
 * and a cash refund) cannot both see the same money in the drawer.
 */
export async function moveDrawerCash(tx: Tx, input: DrawerMovementInput) {
  const session = await takeOpenDay(tx, {
    storeId: input.storeId,
    accountId: input.actorId,
    now: new Date(),
    lock: 'update',
  });
  if (input.clientKey) {
    const [replay] = await tx
      .select()
      .from(drawerMovements)
      .where(and(eq(drawerMovements.storeId, input.storeId), eq(drawerMovements.clientKey, input.clientKey)));
    if (replay) {
      if (replay.amountPaise !== input.amountPaise || replay.direction !== input.direction) {
        throw new AppError(409, ErrorCode.IdempotencyConflict, 'This request key was used for a different amount');
      }
      return replay;
    }
  }
  if (input.direction === 'out') await assertDrawerHas(tx, session, input.amountPaise);
  const [row] = await tx
    .insert(drawerMovements)
    .values({
      id: newId(IdPrefix.DrawerMovement),
      storeId: input.storeId,
      daySessionId: session.id,
      direction: input.direction,
      amountPaise: input.amountPaise,
      reason: input.reason,
      refKind: input.refKind ?? null,
      refId: input.refId ?? null,
      note: input.note ?? null,
      clientKey: input.clientKey ?? null,
      createdBy: input.actorId,
    })
    .returning();
  return row!;
}

/** Refuse to take out more cash than the drawer should hold. The caller holds the session exclusively. */
export async function assertDrawerHas(tx: Tx, session: Parameters<typeof expectedCash>[1], amountPaise: number) {
  if (amountPaise > (await expectedCash(tx, session))) {
    throw new AppError(409, ErrorCode.PosDrawerShort, 'There is not that much cash in the drawer: ask a manager');
  }
}
