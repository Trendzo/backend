/** What the store owes its suppliers, and what it spent. Always computed from the documents, never stored. */
import { sql } from 'drizzle-orm';
import type { Executor } from '@/shared/db/executor.js';

export type LedgerEntry = {
  date: string;
  kind: 'opening' | 'bill' | 'return' | 'payment' | 'refund';
  refId: string;
  number: string | null;
  /** Positive raises what the store owes. */
  amountPaise: number;
  balancePaise: number;
};

/** The one definition of a supplier's account, shared by the statement and the balances. */
const entries = (storeId: string) => sql`
  SELECT s.id AS supplier_id, to_char(s.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS date, 'opening' AS kind,
         s.id AS ref_id, NULL::text AS number, s.opening_balance_paise AS amount, 0 AS ord, s.created_at AS at
    FROM suppliers s WHERE s.store_id = ${storeId} AND s.opening_balance_paise > 0
  UNION ALL
  SELECT supplier_id, bill_date, 'bill', id, supplier_bill_no, payable_paise, 1, posted_at
    FROM purchase_bills WHERE store_id = ${storeId} AND supplier_id IS NOT NULL AND status IN ('posted', 'reversed')
  UNION ALL
  SELECT b.supplier_id, r.return_date, 'return', r.id, r.number, -r.payable_reduction_paise, 2, r.created_at
    FROM purchase_returns r JOIN purchase_bills b ON b.id = r.bill_id WHERE r.store_id = ${storeId}
  UNION ALL
  SELECT supplier_id, paid_date, CASE direction WHEN 'out' THEN 'payment' ELSE 'refund' END, id, reference,
         CASE direction WHEN 'out' THEN -amount_paise ELSE amount_paise END, 3, created_at
    FROM supplier_payments WHERE store_id = ${storeId} AND supplier_id IS NOT NULL AND voided_at IS NULL`;

export async function supplierLedger(exec: Executor, storeId: string, supplierId: string): Promise<LedgerEntry[]> {
  const res = await exec.execute(sql`
    SELECT date, kind, ref_id, number, amount::bigint AS amount FROM (${entries(storeId)}) e
    WHERE supplier_id = ${supplierId} ORDER BY kind <> 'opening', date, ord, at`);
  let balance = 0;
  return (res.rows as Array<Record<string, string>>).map((r) => {
    balance += Number(r.amount);
    return {
      date: r.date!,
      kind: r.kind as LedgerEntry['kind'],
      refId: r.ref_id!,
      number: r.number ?? null,
      amountPaise: Number(r.amount),
      balancePaise: balance,
    };
  });
}

const AGE_BUCKETS = ['notDuePaise', 'days1to30Paise', 'days31to60Paise', 'days61to90Paise', 'over90Paise'] as const;

/**
 * Per supplier: unpaid bills by how overdue they are, the opening balance, and money paid ahead. The three add
 * up to the ledger balance (`balancePaise`).
 */
export async function payables(exec: Executor, storeId: string, today: string) {
  const bills = await exec.execute(sql`
    SELECT supplier_id, greatest(${today}::date - coalesce(due_date, bill_date)::date, 0) AS overdue,
           sum(payable_paise
             - coalesce((SELECT sum(payable_reduction_paise) FROM purchase_returns r WHERE r.bill_id = b.id), 0)
             - coalesce((SELECT sum(amount_paise) FROM supplier_payment_allocations a WHERE a.bill_id = b.id), 0))::bigint AS due
    FROM purchase_bills b
    WHERE store_id = ${storeId} AND supplier_id IS NOT NULL AND status IN ('posted', 'reversed')
    GROUP BY 1, 2`);
  const balances = await exec.execute(sql`
    SELECT s.id, s.name, s.opening_balance_paise::bigint AS opening, coalesce(sum(e.amount), 0)::bigint AS balance
    FROM suppliers s LEFT JOIN (${entries(storeId)}) e ON e.supplier_id = s.id
    WHERE s.store_id = ${storeId} GROUP BY s.id ORDER BY s.name`);

  return (balances.rows as Array<Record<string, string>>).map((s) => {
    const aging = Object.fromEntries(AGE_BUCKETS.map((k) => [k, 0])) as Record<(typeof AGE_BUCKETS)[number], number>;
    for (const row of bills.rows as Array<Record<string, string>>) {
      if (row.supplier_id !== s.id) continue;
      const days = Number(row.overdue);
      aging[AGE_BUCKETS[days === 0 ? 0 : Math.min(Math.ceil(days / 30), 4)]!] += Number(row.due);
    }
    const openingPaise = Number(s.opening);
    const balancePaise = Number(s.balance);
    const unpaid = AGE_BUCKETS.reduce((n, k) => n + aging[k], 0);
    // Money paid and not set against any bill, less refunds received.
    return { supplierId: s.id!, name: s.name!, ...aging, openingPaise, advancePaise: unpaid + openingPaise - balancePaise, balancePaise };
  });
}

/** Spend by category between two dates, returns deducted, voided entries left out. */
export async function expenseTotals(exec: Executor, storeId: string, from: string, to: string) {
  const res = await exec.execute(sql`
    SELECT category, sum(taxable)::bigint AS taxable, sum(tax)::bigint AS tax,
           coalesce(sum(tax) FILTER (WHERE itc_status = 'ineligible'), 0)::bigint AS unclaimable
    FROM (
      SELECT l.expense_category AS category, l.taxable_paise AS taxable,
             l.cgst_paise + l.sgst_paise + l.igst_paise + l.cess_paise AS tax, l.itc_status
      FROM purchase_bill_lines l JOIN purchase_bills b ON b.id = l.bill_id
      WHERE b.store_id = ${storeId} AND b.status IN ('posted', 'reversed')
        AND l.expense_category IS NOT NULL AND b.bill_date BETWEEN ${from} AND ${to}
      UNION ALL
      SELECT l.expense_category, -rl.taxable_paise, -(rl.cgst_paise + rl.sgst_paise + rl.igst_paise + rl.cess_paise), l.itc_status
      FROM purchase_return_lines rl
      JOIN purchase_returns r ON r.id = rl.return_id
      JOIN purchase_bill_lines l ON l.id = rl.bill_line_id
      WHERE r.store_id = ${storeId} AND l.expense_category IS NOT NULL AND r.return_date BETWEEN ${from} AND ${to}
    ) x GROUP BY category ORDER BY category`);
  return (res.rows as Array<Record<string, string>>).map((r) => ({
    category: r.category!,
    taxablePaise: Number(r.taxable),
    taxPaise: Number(r.tax),
    unclaimableTaxPaise: Number(r.unclaimable),
  }));
}
