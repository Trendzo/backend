/**
 * Admin driver directory + account management. Suspending a driver blocks their token
 * (the auth middleware rejects non-active drivers) and removes them from dispatch.
 */
import { and, count, desc, eq, inArray, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import {
  deliveryAgents,
  driverCashDeposits,
  driverCashLedger,
  driverEarnings,
  orders,
} from '@/db/schema/index.js';
import { gateMoneyAction } from '@/shared/approvals/gate.js';
import { recordAudit } from '@/shared/audit.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import type { Tx } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import {
  computeDriverCashTotals,
  computeDriverCashTotalsByDriver,
} from '@/shared/driver-cash/balance.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import type { OrderStatus } from '@/shared/orders/state-machine.js';
import type {
  DecideDepositBody,
  ListDepositsQuery,
  ListDriversQuery,
  ReimburseBody,
  SuspendDriverBody,
} from './drivers.validators.js';

const ACTIVE_DELIVERY_STATUSES: OrderStatus[] = [
  'packed',
  'picked_up',
  'out_for_delivery',
  'at_door',
  'returning_to_store',
];

/**
 * Per-driver outstanding cash. A driver who has handed back more in COD refunds than
 * he collected goes NEGATIVE — correct, and it means the platform owes him.
 */
async function cashOutstandingByDriver(): Promise<Map<string, number>> {
  const totals = await computeDriverCashTotalsByDriver(db);
  return new Map([...totals].map(([driverId, t]) => [driverId, t.outstandingPaise]));
}

export async function listDrivers(input: { query: z.infer<typeof ListDriversQuery> }) {
  const rows = await db.query.deliveryAgents.findMany({
    orderBy: (d, { desc: dd }) => dd(d.createdAt),
  });
  const loadRows = await db
    .select({ driverId: orders.assignedAgentId, n: count() })
    .from(orders)
    .where(inArray(orders.status, ACTIVE_DELIVERY_STATUSES))
    .groupBy(orders.assignedAgentId);
  const load = new Map<string, number>();
  for (const r of loadRows) if (r.driverId) load.set(r.driverId, Number(r.n));
  const cash = await cashOutstandingByDriver();
  const pendingRows = await db.query.driverCashDeposits.findMany({
    where: eq(driverCashDeposits.status, 'pending'),
    columns: { id: true, driverId: true, amountPaise: true },
  });
  const pendingByDriver = new Map(pendingRows.map((p) => [p.driverId, p]));

  const q = input.query.q?.trim().toLowerCase();
  const status = input.query.status;

  const list = rows
    .filter((d) => (status ? d.status === status : true))
    .filter((d) =>
      q
        ? (d.name ?? '').toLowerCase().includes(q) ||
          d.phone.replace(/\D/g, '').includes(q.replace(/\D/g, '')) ||
          (d.vehicleNumber ?? '').toLowerCase().includes(q)
        : true,
    )
    .map((d) => ({
      id: d.id,
      name: d.name,
      phone: d.phone,
      vehicleType: d.vehicleType,
      vehicleNumber: d.vehicleNumber,
      city: d.city,
      status: d.status,
      activeDeliveries: load.get(d.id) ?? 0,
      currentLat: d.currentLat,
      currentLng: d.currentLng,
      lastLocationAt: d.lastLocationAt,
      createdAt: d.createdAt,
      cashOutstandingPaise: cash.get(d.id) ?? 0,
      pendingDeposit: pendingByDriver.has(d.id)
        ? {
            id: pendingByDriver.get(d.id)!.id,
            amountPaise: pendingByDriver.get(d.id)!.amountPaise,
          }
        : null,
    }));
  return ok(list);
}

/** One driver: profile + cash + lifetime earnings + recent deposits + live load. */
export async function getDriverDetail(input: { id: string }) {
  const d = await db.query.deliveryAgents.findFirst({ where: eq(deliveryAgents.id, input.id) });
  if (!d) throw new AppError(404, ErrorCode.NotFound, 'Driver not found');

  const cash = await computeDriverCashTotals(db, input.id);
  const [earn] = await db
    .select({
      total: sql<number>`coalesce(sum(${driverEarnings.totalPaise}), 0)::int`,
      legs: sql<number>`count(*)::int`,
    })
    .from(driverEarnings)
    .where(eq(driverEarnings.driverId, input.id));
  const [active] = await db
    .select({ n: count() })
    .from(orders)
    .where(and(eq(orders.assignedAgentId, input.id), inArray(orders.status, ACTIVE_DELIVERY_STATUSES)));
  const deposits = await db.query.driverCashDeposits.findMany({
    where: eq(driverCashDeposits.driverId, input.id),
    orderBy: desc(driverCashDeposits.createdAt),
    limit: 10,
  });

  return ok({
    driver: d,
    cash,
    earnings: { totalPaise: earn?.total ?? 0, legs: earn?.legs ?? 0 },
    activeDeliveries: Number(active?.n ?? 0),
    deposits,
  });
}

/** Ops queue: cash deposits across drivers (default: pending). */
export async function listCashDeposits(input: { query: z.infer<typeof ListDepositsQuery> }) {
  const status = input.query.status ?? 'pending';
  const rows = await db.query.driverCashDeposits.findMany({
    where: eq(driverCashDeposits.status, status),
    orderBy: desc(driverCashDeposits.createdAt),
    limit: 100,
    with: { driver: { columns: { id: true, name: true, phone: true } } },
  });
  return ok(rows);
}

/** Lock the driver row: every cash decision for one driver (deposit, repayment, suspension) queues behind it. */
async function lockDriver(tx: Tx, id: string) {
  const [d] = await tx
    .select({ id: deliveryAgents.id, status: deliveryAgents.status })
    .from(deliveryAgents)
    .where(eq(deliveryAgents.id, id))
    .for('update');
  if (!d) throw new AppError(404, ErrorCode.NotFound, 'Driver not found');
  return d;
}

/**
 * Ops desk received the physical cash — confirm the deposit. Guarded flip pending→confirmed; the
 * 'deposited' ledger entry lands in the same tx (exactly-once via the flip + the partial unique on
 * deposit_id). The amount is re-checked against what the driver holds NOW: cash he no longer owes
 * (a refund he paid out since the deposit was declared) cannot be deposited, which would push his
 * balance below what the platform actually owes him.
 */
export async function confirmDeposit(input: {
  auth: AccessTokenPayload;
  id: string;
  depositId: string;
  body: z.infer<typeof DecideDepositBody>;
  requestId?: string;
}) {
  const result = await db.transaction(async (tx) => {
    await lockDriver(tx, input.id);
    const { outstandingPaise } = await computeDriverCashTotals(tx, input.id);
    const [pending] = await tx
      .select({ amountPaise: driverCashDeposits.amountPaise })
      .from(driverCashDeposits)
      .where(
        and(
          eq(driverCashDeposits.id, input.depositId),
          eq(driverCashDeposits.driverId, input.id),
          eq(driverCashDeposits.status, 'pending'),
        ),
      );
    if (pending && pending.amountPaise > outstandingPaise) {
      throw new AppError(
        409,
        ErrorCode.InvalidState,
        `The driver holds ${(Math.max(outstandingPaise, 0) / 100).toFixed(2)} rupees of cash, less than this deposit (${(pending.amountPaise / 100).toFixed(2)}); reject it or ask the driver to declare the right amount`,
        { outstandingPaise },
      );
    }
    const [flipped] = await tx
      .update(driverCashDeposits)
      .set({
        status: 'confirmed',
        decidedByAdminId: input.auth.sub,
        decidedAt: new Date(),
        adminNote: input.body.note ?? null,
      })
      .where(
        and(
          eq(driverCashDeposits.id, input.depositId),
          eq(driverCashDeposits.driverId, input.id),
          eq(driverCashDeposits.status, 'pending'),
        ),
      )
      .returning({ id: driverCashDeposits.id, amountPaise: driverCashDeposits.amountPaise });
    if (!flipped) return null;
    await tx.insert(driverCashLedger).values({
      id: newId(IdPrefix.DriverCashLedger),
      driverId: input.id,
      entryKind: 'deposited',
      amountPaise: flipped.amountPaise,
      depositId: flipped.id,
    });
    await recordAudit(
      {
        actor: input.auth,
        action: 'driver_cash.deposit_confirm',
        resourceKind: 'driver_cash_deposit',
        resourceId: flipped.id,
        after: { driverId: input.id, amountPaise: flipped.amountPaise },
        note: input.body.note ?? null,
        ...(input.requestId && { requestId: input.requestId }),
      },
      { tx },
    );
    return flipped;
  });
  if (!result) {
    throw new AppError(409, ErrorCode.InvalidState, 'Deposit is not pending (already decided?)');
  }
  return ok({ depositId: result.id, amountPaise: result.amountPaise, status: 'confirmed' });
}

/** Deposit declared but cash never arrived / amount wrong — reject; nothing moves. */
export async function rejectDeposit(input: {
  auth: AccessTokenPayload;
  id: string;
  depositId: string;
  body: z.infer<typeof DecideDepositBody>;
  requestId?: string;
}) {
  const flipped = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(driverCashDeposits)
      .set({
        status: 'rejected',
        decidedByAdminId: input.auth.sub,
        decidedAt: new Date(),
        adminNote: input.body.note ?? null,
      })
      .where(
        and(
          eq(driverCashDeposits.id, input.depositId),
          eq(driverCashDeposits.driverId, input.id),
          eq(driverCashDeposits.status, 'pending'),
        ),
      )
      .returning({ id: driverCashDeposits.id, amountPaise: driverCashDeposits.amountPaise });
    if (!row) return null;
    await recordAudit(
      {
        actor: input.auth,
        action: 'driver_cash.deposit_reject',
        resourceKind: 'driver_cash_deposit',
        resourceId: row.id,
        after: { driverId: input.id, amountPaise: row.amountPaise },
        note: input.body.note ?? null,
        ...(input.requestId && { requestId: input.requestId }),
      },
      { tx },
    );
    return row;
  });
  if (!flipped) {
    throw new AppError(409, ErrorCode.InvalidState, 'Deposit is not pending (already decided?)');
  }
  return ok({ depositId: flipped.id, status: 'rejected' });
}

/**
 * Repay a driver the cash he paid out of pocket (his balance is negative). Never more than the platform
 * owes him, so a repayment can bring the balance back to zero but not past it; keyed, so a retry returns the
 * repayment already made; gated by maker-checker above the threshold; audited.
 */
export async function reimburseDriver(input: {
  auth: AccessTokenPayload;
  id: string;
  body: z.infer<typeof ReimburseBody>;
  requestId?: string;
}) {
  const { auth, id, body } = input;
  const entry = await db.transaction(async (tx) => {
    await lockDriver(tx, id);
    const [prior] = await tx
      .select()
      .from(driverCashLedger)
      .where(and(eq(driverCashLedger.entryKind, 'reimbursement'), eq(driverCashLedger.reimbursementKey, body.idempotencyKey)));
    if (prior) {
      if (prior.driverId !== id || prior.amountPaise !== body.amountPaise) {
        throw new AppError(409, ErrorCode.IdempotencyConflict, 'This key was already used for a different repayment');
      }
      return { ...prior, replayed: true };
    }
    const { outstandingPaise } = await computeDriverCashTotals(tx, id);
    const owed = Math.max(-outstandingPaise, 0);
    if (body.amountPaise > owed) {
      throw new AppError(
        409,
        ErrorCode.ExceedsBalance,
        owed === 0
          ? 'The platform owes this driver nothing'
          : `The platform owes this driver ${(owed / 100).toFixed(2)} rupees; a repayment cannot be more`,
        { owedPaise: owed },
      );
    }
    const [created] = await tx
      .insert(driverCashLedger)
      .values({
        id: newId(IdPrefix.DriverCashLedger),
        driverId: id,
        entryKind: 'reimbursement',
        amountPaise: body.amountPaise,
        note: body.reason,
        reimbursementKey: body.idempotencyKey,
        recordedByAdminId: auth.sub,
      })
      .returning();
    await gateMoneyAction(tx, {
      auth,
      action: 'driver_cash.reimburse',
      resourceKind: 'driver_cash_ledger',
      resourceId: created!.id,
      approval: {
        kind: 'driver_reimbursement',
        subjectId: id,
        payload: { driverId: id, amountPaise: body.amountPaise, idempotencyKey: body.idempotencyKey },
        amountPaise: body.amountPaise,
        approvalId: body.approvalId,
        reason: body.reason,
      },
      after: { driverId: id, amountPaise: body.amountPaise, outstandingAfterPaise: outstandingPaise + body.amountPaise },
      ...(input.requestId && { requestId: input.requestId }),
    });
    return { ...created!, replayed: false };
  });
  return ok({ id: entry.id, driverId: id, amountPaise: entry.amountPaise, replayed: entry.replayed });
}

async function setStatus(tx: Tx, id: string, status: 'active' | 'suspended') {
  const rows = await tx
    .update(deliveryAgents)
    .set({ status })
    .where(eq(deliveryAgents.id, id))
    .returning({ id: deliveryAgents.id });
  if (rows.length === 0) throw new AppError(404, ErrorCode.NotFound, 'Driver not found');
  return ok({ id, status });
}

/**
 * Suspending a driver who still holds the platform's cash needs a yes: the cash does not go away, the driver
 * just stops being on the road, and someone must collect it. The answer comes back with the amount.
 */
export async function suspendDriver(input: {
  auth: AccessTokenPayload;
  id: string;
  body: z.infer<typeof SuspendDriverBody>;
  requestId?: string;
}) {
  return db.transaction(async (tx) => {
    const driver = await lockDriver(tx, input.id);
    const { outstandingPaise } = await computeDriverCashTotals(tx, input.id);
    if (outstandingPaise > 0 && !input.body.acknowledgeOutstandingCash) {
      throw new AppError(
        409,
        ErrorCode.InvalidState,
        `This driver still holds ${(outstandingPaise / 100).toFixed(2)} rupees of the platform's cash; suspend only after confirming you will collect it`,
        { outstandingPaise },
      );
    }
    // Free any packed order this driver was holding so it returns to the dispatch pool.
    await tx
      .update(orders)
      .set({ assignedAgentId: null, agentHandoffCode: null, agentAssignedAt: null })
      .where(and(eq(orders.assignedAgentId, input.id), eq(orders.status, 'packed')));
    const res = await setStatus(tx, input.id, 'suspended');
    await recordAudit(
      {
        actor: input.auth,
        action: 'driver.suspend',
        resourceKind: 'driver',
        resourceId: input.id,
        before: { status: driver.status },
        after: { status: 'suspended', outstandingCashPaise: outstandingPaise },
        note: input.body.reason ?? null,
        ...(input.requestId && { requestId: input.requestId }),
      },
      { tx },
    );
    return res;
  });
}

export async function activateDriver(input: { auth: AccessTokenPayload; id: string; requestId?: string }) {
  return db.transaction(async (tx) => {
    const driver = await lockDriver(tx, input.id);
    const res = await setStatus(tx, input.id, 'active');
    await recordAudit(
      {
        actor: input.auth,
        action: 'driver.activate',
        resourceKind: 'driver',
        resourceId: input.id,
        before: { status: driver.status },
        after: { status: 'active' },
        ...(input.requestId && { requestId: input.requestId }),
      },
      { tx },
    );
    return res;
  });
}
