/**
 * The POS day session: the store's cash drawer for one business date on the Indian calendar.
 *
 * Every money event at the counter (sale, return, exchange, void) takes the session of today's IST date INSIDE its
 * own transaction, opening it if the store never opened the day by hand, and refuses a closed one. The row is held
 * under a share lock until the event commits, and closing is an UPDATE of that row, so a close waits for every sale
 * in flight, counts them, and any sale that starts after it is refused: a closed day's count never misses a sale.
 *
 * A day nobody closed is closed by `sweepUnreconciledDays` the next morning, without a count (`unreconciled`).
 */
import { and, eq, lt, sql } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { drawerMovements, posDaySessions, posPayments, posSales } from '@/db/schema/index.js';
import { casStatus } from '@/shared/db/cas.js';
import type { Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { istDate } from '@/shared/time/ist.js';

export type DaySession = typeof posDaySessions.$inferSelect;

/** Who is taking the day: a cashier at the counter, or nobody (the sweep). */
export type SessionLock = 'share' | 'update';

/**
 * Today's session for the money event about to be written: opened if it is the first event of the date, locked until
 * the caller's transaction ends, and open. `update` is for a cash refund, which must read the drawer and write the
 * refund as one step against other refunds; every other event only needs to keep the day from closing under it.
 */
export async function takeOpenDay(
  tx: Tx,
  input: { storeId: string; accountId: string; now: Date; lock?: SessionLock },
): Promise<DaySession> {
  const businessDate = istDate(input.now);
  await tx
    .insert(posDaySessions)
    .values({
      id: newId(IdPrefix.PosDaySession),
      storeId: input.storeId,
      businessDate,
      status: 'open',
      openedByAccountId: input.accountId,
    })
    .onConflictDoNothing({ target: [posDaySessions.storeId, posDaySessions.businessDate] });
  const [session] = await tx
    .select()
    .from(posDaySessions)
    .where(and(eq(posDaySessions.storeId, input.storeId), eq(posDaySessions.businessDate, businessDate)))
    .for(input.lock ?? 'share');
  if (!session) throw new Error('POS day session vanished after it was opened');
  if (session.status !== 'open') {
    throw new AppError(
      409,
      ErrorCode.PosDayClosed,
      `The day ${businessDate} is closed. A manager must reopen it before another sale, return or void.`,
    );
  }
  return session;
}

/** What moved the drawer in this session: cash sales and refunds (completed documents), and paid-in / paid-out. */
export async function sessionCash(exec: Pick<typeof Db, 'select'>, sessionId: string) {
  const sales = await exec
    .select({
      direction: posPayments.direction,
      total: sql<number>`coalesce(sum(${posPayments.amountPaise}), 0)::bigint`,
    })
    .from(posPayments)
    .innerJoin(posSales, eq(posSales.id, posPayments.saleId))
    .where(
      and(
        eq(posSales.daySessionId, sessionId),
        eq(posSales.status, 'completed'),
        eq(posPayments.method, 'cash'),
      ),
    )
    .groupBy(posPayments.direction);
  const movements = await exec
    .select({
      direction: drawerMovements.direction,
      total: sql<number>`coalesce(sum(${drawerMovements.amountPaise}), 0)::bigint`,
    })
    .from(drawerMovements)
    .where(eq(drawerMovements.daySessionId, sessionId))
    .groupBy(drawerMovements.direction);
  const of = (rows: Array<{ direction: string; total: number }>, direction: string) =>
    Number(rows.find((r) => r.direction === direction)?.total ?? 0);
  return {
    collectedPaise: of(sales, 'collect'),
    refundedPaise: of(sales, 'refund'),
    paidInPaise: of(movements, 'in'),
    paidOutPaise: of(movements, 'out'),
  };
}

/** The drawer formula: float, plus what came in, less what went out. */
export const drawerBalance = (openingFloatPaise: number, c: Awaited<ReturnType<typeof sessionCash>>) =>
  openingFloatPaise + c.collectedPaise - c.refundedPaise + c.paidInPaise - c.paidOutPaise;

/** Cash that should be in the drawer. */
export async function expectedCash(exec: Pick<typeof Db, 'select'>, session: DaySession): Promise<number> {
  return drawerBalance(session.openingFloatPaise, await sessionCash(exec, session.id));
}

/**
 * Close the day: ONE compare-and-swap open → closed, then the expected cash is read in the same transaction. The
 * swap waits for every sale holding the session, so the expected cash includes them all.
 */
export async function closeDay(
  tx: Tx,
  sessionId: string,
  input: { closedByAccountId: string | null; countedCashPaise: number | null; note?: string | null },
): Promise<DaySession> {
  const closed = await casStatus(tx, posDaySessions, sessionId, 'open', {
    status: 'closed',
    closedByAccountId: input.closedByAccountId,
    closedAt: new Date(),
    countedCashPaise: input.countedCashPaise,
    unreconciled: input.countedCashPaise === null,
    note: input.note ?? null,
  });
  const expected = await expectedCash(tx, closed);
  const [row] = await tx
    .update(posDaySessions)
    .set({
      expectedCashPaise: expected,
      cashVariancePaise: input.countedCashPaise === null ? null : input.countedCashPaise - expected,
    })
    .where(eq(posDaySessions.id, sessionId))
    .returning();
  return row!;
}

/** A manager reopens a closed day to take a late sale or correct one. The reason is the caller's audit note. */
export async function reopenDay(tx: Tx, sessionId: string): Promise<DaySession> {
  return casStatus(tx, posDaySessions, sessionId, 'closed', {
    status: 'open',
    closedByAccountId: null,
    closedAt: null,
    countedCashPaise: null,
    expectedCashPaise: null,
    cashVariancePaise: null,
    unreconciled: false,
  });
}

/**
 * Close every session of an earlier IST date that is still open, without a count. Returns how many it closed.
 * Idempotent and safe to run on several instances: each close is its own compare-and-swap.
 */
export async function sweepUnreconciledDays(database: typeof Db, now: Date): Promise<number> {
  const today = istDate(now);
  const stale = await database
    .select({ id: posDaySessions.id })
    .from(posDaySessions)
    .where(and(eq(posDaySessions.status, 'open'), lt(posDaySessions.businessDate, today)));
  let closed = 0;
  for (const s of stale) {
    try {
      await database.transaction((tx) => closeDay(tx, s.id, { closedByAccountId: null, countedCashPaise: null }));
      closed += 1;
    } catch (err) {
      // Someone closed it between the read and the swap: that is the outcome we wanted.
      if (!(err instanceof AppError && err.httpStatus === 409)) throw err;
    }
  }
  return closed;
}
