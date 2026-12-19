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
 *     fails until it is), so the list can only shrink. Its end state is empty (Phase 7).
 *
 * Static check, by design: it is cheap and runs with the unit suite. A controller is
 * compliant when it calls recordAudit at least once and every call passes `{ tx }`.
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
  'money-approvals/money-approvals',
];

/** Not yet on `recordAudit(..., { tx })`. Value = the plan phase that rewrites it. */
const KNOWN_GAPS: Record<string, string> = {
  'settlement/settlement': 'Phase 2',
  'early-disbursement/early-disbursement': 'Phase 2',
  'recovery/recovery': 'Phase 2',
  'payout-holds/payout-holds': 'Phase 2',
  'payout-adjustments/payout-adjustments': 'Phase 2',
  'wallet/wallet': 'Phase 7',
  'loyalty/loyalty': 'Phase 7',
  'payments/payments': 'Phase 4',
  'fees/fees': 'Phase 2',
  'invoicing/invoicing': 'Phase 5',
  'orders/orders': 'Phase 3',
  'store-orders/store-orders': 'Phase 3',
  'store-returns/store-returns': 'Phase 3',
  'returns/returns': 'Phase 3',
  'disputes/disputes': 'Phase 2',
};

function compliant(name: string): boolean {
  const file = resolve(process.cwd(), 'src/modules/admin', `${name}.controller.ts`);
  const source = readFileSync(file, 'utf8');
  const calls = source.match(/recordAudit\(/g)?.length ?? 0;
  const withTx = source.match(/\{\s*tx\s*[,}]/g)?.length ?? 0;
  return calls > 0 && withTx >= calls;
}

describe('admin money controllers write audit rows in the money transaction', () => {
  it('every controller is compliant or explicitly listed as a known gap, and the list only shrinks', () => {
    const notCompliant = MONEY_CONTROLLERS.filter((c) => !compliant(c)).sort();
    expect(notCompliant).toEqual(Object.keys(KNOWN_GAPS).sort());
  });

  it('every listed controller exists', () => {
    for (const name of [...MONEY_CONTROLLERS, ...Object.keys(KNOWN_GAPS)]) {
      expect(() => readFileSync(resolve(process.cwd(), 'src/modules/admin', `${name}.controller.ts`), 'utf8')).not.toThrow();
    }
  });
});
