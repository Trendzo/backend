/**
 * Audit coverage ratchet for admin money controllers.
 *
 * Every admin controller that moves or decides money must write its audit row INSIDE the
 * same transaction (`recordAudit(..., { tx })`), so the trail commits or rolls back with the
 * change. Most of these controllers pre-date the primitive and are rewritten in later
 * phases, so the gap is tracked explicitly rather than hidden:
 *
 *   - a money controller that is not compliant and not listed in KNOWN_GAPS fails this test;
 *   - a listed controller that becomes compliant MUST be removed from KNOWN_GAPS (the test
 *     fails until it is), so the list can only shrink. Its end state is empty (Phase 8).
 *
 * Static check, by design: it is cheap and runs with the unit suite. A controller is
 * compliant when it audits at least once and every audit is inside a transaction: either
 * `recordAudit(..., { tx })`, or `gateMoneyAction(tx, ...)` (approval + audit in the caller's tx).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Admin controllers that mutate money, payouts, refunds, wallets, invoices or fees. */
const MONEY_CONTROLLERS = [
  'settlement/settlement',
  'early-disbursement/early-disbursement',
  'recovery/recovery',
  'payout-holds/payout-holds',
  'payout-adjustments/payout-adjustments',
  'wallet/wallet',
  'loyalty/loyalty',
  'payments/payments',
  'fees/fees',
  'invoicing/invoicing',
  'orders/orders',
  'store-orders/store-orders',
  'store-returns/store-returns',
  'returns/returns',
  'disputes/disputes',
  'issues/issues',
  'money-approvals/money-approvals',
  'order-money-repair/order-money-repair',
  // Phase 7: the cash desk (reimbursement, deposits, suspension) and gift-card issue.
  'drivers/drivers',
  'consumers/consumers',
];

/**
 * Not yet on `recordAudit(..., { tx })`. Empty since Phase 8: the last entry (the impersonated-store return desk)
 * moved onto the `inTx` join point of the shared return and held-item actions. A new money controller that skips
 * the transactional audit fails this test instead of being added here.
 */
const KNOWN_GAPS: Record<string, string> = {};

function compliant(name: string, portal: 'admin' | 'retailer' = 'admin'): boolean {
  const file = resolve(process.cwd(), 'src/modules', portal, `${name}.controller.ts`);
  const source = readFileSync(file, 'utf8');
  const audits = source.match(/recordAudit\(/g)?.length ?? 0;
  const auditsInTx = source.match(/\{\s*tx\s*[,}]/g)?.length ?? 0;
  const gates = source.match(/gateMoneyAction\(/g)?.length ?? 0;
  const gatesInTx = source.match(/gateMoneyAction\(tx,/g)?.length ?? 0;
  return audits + gates > 0 && auditsInTx >= audits && gatesInTx === gates;
}

describe('admin money controllers write audit rows in the money transaction', () => {
  it('every controller is compliant or explicitly listed as a known gap, and the list only shrinks', () => {
    const notCompliant = MONEY_CONTROLLERS.filter((c) => !compliant(c)).sort();
    expect(notCompliant).toEqual(Object.keys(KNOWN_GAPS).sort());
  });

  // A retailer's own books: no approval, but every change still leaves its trail in the same transaction.
  it.each(['bills', 'payments', 'suppliers', 'reports'])('retailer finance %s writes are audited in their transaction', (name) => {
    expect(compliant(`finance/${name}`, 'retailer')).toBe(true);
  });

  it('every listed controller exists', () => {
    for (const name of [...MONEY_CONTROLLERS, ...Object.keys(KNOWN_GAPS)]) {
      expect(() => readFileSync(resolve(process.cwd(), 'src/modules/admin', `${name}.controller.ts`), 'utf8')).not.toThrow();
    }
  });
});
