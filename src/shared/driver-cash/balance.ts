/**
 * Driver cash ledger totals — one definition.
 *
 * `Σcollected − Σdeposited` was hand-copied into three surfaces (the driver's own
 * balance, the admin driver list, the admin driver detail). Adding the subtractive
 * `refund_paid` kind to only some of them would have silently overstated a driver's
 * liability in exactly the surfaces that were missed, so the math moves here.
 *
 * A driver whose refunds exceed his collections goes NEGATIVE. That is correct and
 * means the platform owes him; a recorded 'reimbursement' brings it back toward zero.
 */
import { eq, sql } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { driverCashLedger } from '@/db/schema/index.js';

export type DriverCashTotals = {
  collectedTotalPaise: number;
  depositedTotalPaise: number;
  /** Cash handed back to consumers at reverse pickups. */
  refundPaidTotalPaise: number;
  /** Cash the platform repaid the driver for refunds he paid out of pocket. */
  reimbursedTotalPaise: number;
  /** collected − deposited − refundPaid + reimbursed. Negative = the platform owes the driver. */
  outstandingPaise: number;
};

const ZERO: DriverCashTotals = {
  collectedTotalPaise: 0,
  depositedTotalPaise: 0,
  refundPaidTotalPaise: 0,
  reimbursedTotalPaise: 0,
  outstandingPaise: 0,
};

function totalsOf(row: {
  collected: number;
  deposited: number;
  refundPaid: number;
  reimbursed: number;
}): DriverCashTotals {
  return {
    collectedTotalPaise: row.collected,
    depositedTotalPaise: row.deposited,
    refundPaidTotalPaise: row.refundPaid,
    reimbursedTotalPaise: row.reimbursed,
    outstandingPaise: row.collected - row.deposited - row.refundPaid + row.reimbursed,
  };
}

/** Σ amount of one entry kind. Summed as bigint: a driver's lifetime cash passes ₹2.1 crore of int range. */
const kindSum = (kind: string) =>
  sql<number>`coalesce(sum(${driverCashLedger.amountPaise}) filter (where ${driverCashLedger.entryKind} = ${kind}), 0)::bigint`.mapWith(
    Number,
  );
const SUMS = {
  collected: kindSum('collected'),
  deposited: kindSum('deposited'),
  refundPaid: kindSum('refund_paid'),
  reimbursed: kindSum('reimbursement'),
};

export async function computeDriverCashTotals(
  database: Pick<typeof Db, 'select'>,
  driverId: string,
): Promise<DriverCashTotals> {
  const [row] = await database
    .select(SUMS)
    .from(driverCashLedger)
    .where(eq(driverCashLedger.driverId, driverId));
  return row ? totalsOf(row) : { ...ZERO };
}

/** One grouped scan for the admin driver list, instead of N per-driver queries. */
export async function computeDriverCashTotalsByDriver(
  database: Pick<typeof Db, 'select'>,
): Promise<Map<string, DriverCashTotals>> {
  const rows = await database
    .select({ driverId: driverCashLedger.driverId, ...SUMS })
    .from(driverCashLedger)
    .groupBy(driverCashLedger.driverId);
  return new Map(rows.map((r) => [r.driverId, totalsOf(r)]));
}
