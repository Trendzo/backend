/** The labelled lines that explain how a payout's gross became its net. One list for seller and admin. */
import type { payouts } from '@/db/schema/index.js';

export type PayoutDeduction = { kind: string; label: string; amountPaise: number };

export function payoutDeductions(p: typeof payouts.$inferSelect): PayoutDeduction[] {
  const lines: Array<[string, string, bigint]> = [
    ['commission', 'Platform commission', p.commissionPaise],
    ['commission_tax', 'GST on commission', p.commissionTaxPaise],
    ['tcs', 'TCS collected (GST)', p.tcsPaise],
    ['tds', 'TDS deducted (194-O)', p.tdsPaise],
    ['refunds', 'Refunds held', p.refundsHeldPaise],
    // Signed; shown as its size, as before.
    ['adjustments', 'Adjustments', p.adjustmentsPaise < 0n ? -p.adjustmentsPaise : p.adjustmentsPaise],
  ];
  return lines.flatMap(([kind, label, amount]) => (amount > 0n ? [{ kind, label, amountPaise: Number(amount) }] : []));
}
