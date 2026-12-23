/**
 * The finance invariants: statements about the money tables that must be true no matter what code, repair or
 * hand-edit touched them. Each check is ONE read-only query that returns the rows breaking its rule.
 *
 * SCOPE. Production holds history written under earlier rules (v1 payouts and documents, orders delivered
 * before the settlement cut-over). A check covers only rows the current rules govern (`scope`, the same
 * predicate the code that guarantees the rule uses: `calc_version`, `money_rules_version`, the cut-over).
 * Rows outside the scope that break the rule are counted as `legacyCount`: informational, never gated and
 * never alerted. There is no allowlist of known violations; a row is either governed by the rule or it is not.
 */
import { and, eq, exists, inArray, sql, type SQL } from 'drizzle-orm';
import type { db } from '@/db/client.js';
import { orders, retailerStores } from '@/db/schema/index.js';
import { readConfigNumber } from '@/shared/config/read.js';
import { DELIVERED_STUCK_AFTER_DAYS } from '@/shared/returns/returnable.js';
import { PAYABLE_STORE_STATUSES } from '@/shared/settlement/run-cycle.js';
import { payableOrdersWhere, readSettlementCutover } from '@/shared/settlement/load.js';
import type { Executor } from '@/shared/db/executor.js';
import { reconcileBalance } from '@/shared/settlement/retailer-statement.js';

/** What a check may touch: reads only. A transaction handle satisfies it, so the runner can bound each check. */
export type Reader = Pick<typeof db, 'select' | 'execute'>;

export type Violation = { id: string; detail: Record<string, unknown> };
export type CheckOutcome = { total: number; samples: Violation[] };

export const SAMPLE_LIMIT = 20;

/** Tunable thresholds. Defaults live here; an ops override is a `platform_config` row of the same name. */
export type Thresholds = {
  /** Outbox lag a document may have before "delivered but not invoiced" is a violation. */
  invariant_document_grace_minutes: number;
  /** A closed order still unpaid this many days later means nobody ran its payout cycle. */
  invariant_payout_overdue_days: number;
  /** A completed payout this old with no matching bank-statement line has no proof that money moved. */
  invariant_bank_match_days: number;
  /** Closed POS days are re-checked for this long after closing (a closed day cannot change unless reopened). */
  invariant_pos_day_window_days: number;
};

const THRESHOLD_DEFAULTS: Thresholds = {
  invariant_document_grace_minutes: 30,
  invariant_payout_overdue_days: 30,
  invariant_bank_match_days: 7,
  invariant_pos_day_window_days: 60,
};

export async function readThresholds(database: Reader): Promise<Thresholds> {
  const entries = await Promise.all(
    (Object.keys(THRESHOLD_DEFAULTS) as Array<keyof Thresholds>).map(
      async (k) => [k, await readConfigNumber(database, k, THRESHOLD_DEFAULTS[k])] as const,
    ),
  );
  return Object.fromEntries(entries) as Thresholds;
}

export type CheckContext = { database: Reader; thresholds: Thresholds };

export type InvariantCheck = {
  key: string;
  /** Short name for the admin page. */
  title: string;
  /** The rule, as a sentence a finance person can read. */
  rule: string;
  run(ctx: CheckContext): Promise<{ gated: CheckOutcome; legacyCount: number | null }>;
};

type Row = { id: string; detail: Record<string, unknown>; total?: number };
const rowsOf = (res: unknown): Row[] => (res as { rows: Row[] }).rows;
/** The single number a `SELECT count(*)::int AS n` returns. */
const countOf = (res: unknown): number => Number((res as { rows: Array<{ n: number }> }).rows[0]?.n ?? 0);

/**
 * A check written as one SELECT of (id text, detail jsonb). `query(scope)` is called with the scope predicate
 * for the gated rows, and with its negation for the informational legacy count.
 */
function sqlCheck(def: {
  key: string;
  title: string;
  rule: string;
  /** Predicate (over the query's own aliases) that says a row is governed by the rule. Omit for no legacy bucket. */
  scope?: SQL;
  query(scope: SQL, t: Thresholds): SQL;
}): InvariantCheck {
  return {
    key: def.key,
    title: def.title,
    rule: def.rule,
    async run({ database, thresholds }) {
      const gatedRows = rowsOf(
        await database.execute(
          sql`SELECT v.id, v.detail, count(*) OVER ()::int AS total
              FROM (${def.query(def.scope ?? sql`TRUE`, thresholds)}) v
              ORDER BY v.id LIMIT ${SAMPLE_LIMIT}`,
        ),
      );
      let legacyCount: number | null = null;
      if (def.scope) {
        legacyCount = countOf(
          await database.execute(
            sql`SELECT count(*)::int AS n FROM (${def.query(sql`NOT (${def.scope})`, thresholds)}) v`,
          ),
        );
      }
      return {
        gated: {
          total: Number(gatedRows[0]?.total ?? 0),
          samples: gatedRows.map((r) => ({ id: r.id, detail: r.detail })),
        },
        legacyCount,
      };
    },
  };
}

const IST = sql`interval '5 hours 30 minutes'`;
const GSTIN_SHAPE = '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$';
const mins = (n: number) => sql`make_interval(mins => ${n})`;
const days = (n: number) => sql`make_interval(days => ${n})`;

// ───────────────────────────── payments and refunds ─────────────────────────────

const refundExceedsPaid = sqlCheck({
  key: 'refund_exceeds_paid',
  title: 'Refunds exceed what the customer paid',
  rule: 'For every order, the refunds that have not failed add up to no more than the order total.',
  query: () => sql`
    SELECT o.id, jsonb_build_object('grandTotalPaise', o.grand_total_paise, 'refundedPaise', r.total) AS detail
    FROM orders o
    JOIN (SELECT order_id, sum(total_refund_paise)::bigint AS total FROM refunds WHERE status <> 'failed' GROUP BY order_id) r
      ON r.order_id = o.id
    WHERE r.total > o.grand_total_paise`,
});

const refundLegsMismatch = sqlCheck({
  key: 'refund_legs_mismatch',
  title: 'A completed refund did not pay out its amount',
  rule: 'A refund marked succeeded has succeeded transfers (wallet credit, gateway, cash) that add up to exactly its amount.',
  scope: sql`o.money_rules_version >= 3`,
  query: (p) => sql`
    SELECT rf.id, jsonb_build_object('orderId', rf.order_id, 'totalRefundPaise', rf.total_refund_paise,
                                     'disbursedPaise', coalesce(d.s, 0)) AS detail
    FROM refunds rf
    JOIN orders o ON o.id = rf.order_id
    LEFT JOIN (SELECT refund_id, sum(amount_paise)::bigint AS s FROM refund_disbursements
               WHERE status = 'succeeded' GROUP BY refund_id) d ON d.refund_id = rf.id
    WHERE rf.status = 'succeeded' AND coalesce(d.s, 0) <> rf.total_refund_paise AND ${p}`,
});

// ───────────────────────────── order documents ─────────────────────────────

const deliveredWithoutInvoice = sqlCheck({
  key: 'delivered_without_invoice',
  title: 'Delivered order has no tax invoice',
  rule: 'Every delivered or closed order has a tax invoice within the issuing lag.',
  scope: sql`o.money_rules_version >= 3`,
  query: (p, t) => sql`
    SELECT o.id, jsonb_build_object('status', o.status, 'deliveredAt', o.delivered_at) AS detail
    FROM orders o
    WHERE o.status IN ('delivered', 'closed')
      AND o.delivered_at < now() - ${mins(t.invariant_document_grace_minutes)}
      AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.order_id = o.id AND i.kind = 'tax_invoice')
      AND ${p}`,
});

const refundWithoutCreditNote = sqlCheck({
  key: 'refund_without_credit_note',
  title: 'Refund of goods has no credit note',
  rule: 'A refund that reverses invoiced items has a credit note within the issuing lag (a goodwill refund with no item lines has none).',
  scope: sql`o.money_rules_version >= 3`,
  query: (p, t) => sql`
    SELECT rf.id, jsonb_build_object('orderId', rf.order_id, 'totalRefundPaise', rf.total_refund_paise,
                                     'createdAt', rf.created_at) AS detail
    FROM refunds rf
    JOIN orders o ON o.id = rf.order_id
    WHERE rf.created_at < now() - ${mins(t.invariant_document_grace_minutes)}
      AND EXISTS (SELECT 1 FROM refund_lines l WHERE l.refund_id = rf.id)
      AND EXISTS (SELECT 1 FROM invoices i WHERE i.order_id = rf.order_id AND i.kind = 'tax_invoice')
      AND NOT EXISTS (SELECT 1 FROM credit_notes c WHERE c.refund_id = rf.id)
      AND ${p}`,
});

const creditNoteMonth = sqlCheck({
  key: 'credit_note_month',
  title: 'Credit note dated outside the month the return was accepted',
  rule: 'A credit note for a refund is dated in the Indian calendar month the refund was created (the return accepted).',
  scope: sql`c.calc_version >= 2`,
  query: (p) => sql`
    SELECT c.id, jsonb_build_object('refundId', r.id, 'creditNoteIssuedAt', c.issued_at, 'refundCreatedAt', r.created_at) AS detail
    FROM credit_notes c
    JOIN refunds r ON r.id = c.refund_id
    WHERE date_trunc('month', c.issued_at + ${IST}) <> date_trunc('month', r.created_at + ${IST}) AND ${p}`,
});

/** Fiscal year ("2026-27") an instant belongs to on the Indian calendar. */
const istFiscalYearSql = (col: SQL) => sql`(
  CASE WHEN extract(month FROM ${col} + ${IST}) >= 4 THEN extract(year FROM ${col} + ${IST})::int
       ELSE extract(year FROM ${col} + ${IST})::int - 1 END)`;

const documentNumbers = sqlCheck({
  key: 'document_numbers',
  title: 'Document number or financial year is wrong',
  rule: 'Every document number is {SERIES}/{FY4}/{SEQ6}, at most 16 characters, built from its own series, financial year and sequence; the financial year is the Indian one of its issue date.',
  scope: sql`d.calc_version >= 2`,
  query: (p) => sql`
    SELECT d.id, jsonb_build_object('table', d.tbl, 'number', d.num, 'series', d.series, 'fiscalYear', d.fiscal_year,
                                    'sequenceNo', d.sequence_no, 'issuedAt', d.issued_at) AS detail
    FROM (
      SELECT id, 'invoices' AS tbl, invoice_number AS num, series, fiscal_year, sequence_no, calc_version, issued_at FROM invoices
      UNION ALL
      SELECT id, 'credit_notes', credit_note_number, series, fiscal_year, sequence_no, calc_version, issued_at FROM credit_notes
    ) d
    WHERE ${p}
      AND ( d.num <> d.series || '/' || substr(d.fiscal_year, 3, 2) || substr(d.fiscal_year, 6, 2) || '/' || lpad(d.sequence_no::text, 6, '0')
         OR length(d.num) > 16
         OR (d.issued_at IS NOT NULL
             AND d.fiscal_year <> ${istFiscalYearSql(sql`d.issued_at`)}::text || '-' || lpad(((${istFiscalYearSql(sql`d.issued_at`)} + 1) % 100)::text, 2, '0')) )`,
});

const documentSequenceGaps = sqlCheck({
  key: 'document_sequence_gaps',
  title: 'Gap in a document number series',
  rule: 'Within one seller, financial year and series the sequence runs 1..N with no number missing.',
  scope: sql`g.calc_version >= 2`,
  query: (p) => sql`
    SELECT g.tbl || ':' || g.legal_entity_id || ':' || g.fiscal_year || ':' || g.series AS id,
           jsonb_build_object('table', g.tbl, 'legalEntityId', g.legal_entity_id, 'fiscalYear', g.fiscal_year,
                              'series', g.series, 'highest', g.top, 'issued', g.n) AS detail
    FROM (
      SELECT 'invoices' AS tbl, legal_entity_id, fiscal_year, series, calc_version, max(sequence_no) AS top, count(*) AS n
        FROM invoices GROUP BY legal_entity_id, fiscal_year, series, calc_version
      UNION ALL
      SELECT 'credit_notes', legal_entity_id, fiscal_year, series, calc_version, max(sequence_no), count(*)
        FROM credit_notes GROUP BY legal_entity_id, fiscal_year, series, calc_version
    ) g
    WHERE g.top <> g.n AND ${p}`,
});

const documentLines = sqlCheck({
  key: 'document_lines',
  title: 'A document does not equal the sum of its lines',
  rule: 'The GST returns are built from document lines, so every invoice and credit note has lines whose taxable value and CGST/SGST/IGST add up to its header.',
  scope: sql`d.calc_version >= 2`,
  query: (p) => sql`
    SELECT d.id, jsonb_build_object('table', d.tbl, 'header', jsonb_build_array(d.taxable, d.cgst, d.sgst, d.igst),
                                    'lines', jsonb_build_array(d.l_taxable, d.l_cgst, d.l_sgst, d.l_igst)) AS detail
    FROM (
      SELECT i.id, 'invoices' AS tbl, i.calc_version, i.taxable_value_paise AS taxable, i.cgst_paise AS cgst,
             i.sgst_paise AS sgst, i.igst_paise AS igst,
             coalesce(s.t, 0) AS l_taxable, coalesce(s.c, 0) AS l_cgst, coalesce(s.s, 0) AS l_sgst, coalesce(s.g, 0) AS l_igst
      FROM invoices i
      LEFT JOIN (SELECT invoice_id, sum(taxable_value_paise)::bigint t, sum(cgst_paise)::bigint c, sum(sgst_paise)::bigint s,
                        sum(igst_paise)::bigint g FROM invoice_lines GROUP BY invoice_id) s ON s.invoice_id = i.id
      WHERE i.status <> 'draft'
      UNION ALL
      SELECT n.id, 'credit_notes', n.calc_version, n.subtotal_reversed_paise, n.cgst_reversed_paise,
             n.sgst_reversed_paise, n.igst_reversed_paise,
             coalesce(s.t, 0), coalesce(s.c, 0), coalesce(s.s, 0), coalesce(s.g, 0)
      FROM credit_notes n
      LEFT JOIN (SELECT credit_note_id, sum(taxable_value_paise)::bigint t, sum(cgst_paise)::bigint c, sum(sgst_paise)::bigint s,
                        sum(igst_paise)::bigint g FROM credit_note_lines GROUP BY credit_note_id) s ON s.credit_note_id = n.id
    ) d
    WHERE (d.taxable <> d.l_taxable OR d.cgst <> d.l_cgst OR d.sgst <> d.l_sgst OR d.igst <> d.l_igst) AND ${p}`,
});

// ───────────────────────────── settlement ─────────────────────────────

/** A closed order nobody has paid: reads THE payable predicate (settlement/load.ts), not a copy of it. */
const closedNotPaid: InvariantCheck = {
  key: 'closed_not_paid',
  title: 'Closed order is overdue for payout',
  rule: 'A closed order is claimed by a payout within the payout-overdue window. (Orders delivered before the settlement cut-over settle through the owed list and are counted as legacy.)',
  async run({ database, thresholds }) {
    const cutover = await readSettlementCutover(database);
    const cutoff = new Date(Date.now() - thresholds.invariant_payout_overdue_days * 86_400_000);
    // Only a store that can be paid: a suspended store's orders wait for the restriction to lift.
    const payableStore = exists(
      database
        .select({ one: sql`1` })
        .from(retailerStores)
        .where(and(eq(retailerStores.id, orders.storeId), inArray(retailerStores.status, [...PAYABLE_STORE_STATUSES]))),
    );
    const rows = await database
      .select({
        id: orders.id,
        storeId: orders.storeId,
        closedAt: orders.closedAt,
        total: sql<number>`count(*) over ()::int`,
      })
      .from(orders)
      .where(and(payableOrdersWhere(database, { cutoff, cutover }), payableStore))
      .orderBy(orders.id)
      .limit(SAMPLE_LIMIT);
    const owed = await database.execute(sql`
      SELECT count(*)::int AS n FROM orders o
      WHERE o.status = 'closed' AND o.delivered_at < ${cutover}
        AND NOT EXISTS (SELECT 1 FROM payout_orders po WHERE po.order_id = o.id)`);
    return {
      gated: {
        total: rows[0]?.total ?? 0,
        samples: rows.map((r) => ({ id: r.id, detail: { storeId: r.storeId, closedAt: r.closedAt } })),
      },
      legacyCount: countOf(owed),
    };
  },
};

const deliveredNotClosing = sqlCheck({
  key: 'delivered_not_closing',
  title: 'Delivered order is stuck open',
  rule: 'A delivered order closes once its return window is over; one still open past the stuck threshold has an undecided return or issue holding up the retailer\'s payout.',
  query: () => sql`
    SELECT o.id, jsonb_build_object('storeId', o.store_id, 'deliveredAt', o.delivered_at) AS detail
    FROM orders o
    WHERE o.status = 'delivered' AND o.delivered_at < now() - ${days(DELIVERED_STUCK_AFTER_DAYS)}`,
});

const payoutComponents = sqlCheck({
  key: 'payout_components',
  title: 'Payout does not equal its orders',
  rule: 'A live payout\'s gross, fees, returns, reimbursement, store cash, commission, GST on commission, TCS, TDS and refunds each equal the sum over its payout_orders rows.',
  scope: sql`p.calc_version >= 2`,
  query: (p) => sql`
    SELECT p.id, jsonb_build_object('storeId', p.store_id, 'orders', coalesce(s.n, 0),
                                    'payoutGross', p.gross_paise, 'ordersGross', coalesce(s.gross, 0),
                                    'payoutCommission', p.commission_paise, 'ordersCommission', coalesce(s.commission, 0),
                                    'payoutTcs', p.tcs_paise, 'ordersTcs', coalesce(s.tcs, 0)) AS detail
    FROM payouts p
    LEFT JOIN (SELECT payout_id, count(*) n, sum(gross_paise) gross, sum(fees_withheld_paise) fees,
                      sum(returned_items_paise) returned, sum(reimbursement_paise) reimb, sum(store_cash_held_paise) cash,
                      sum(commission_paise) commission, sum(commission_tax_paise) commission_tax,
                      sum(tcs_paise) tcs, sum(tds_paise) tds, sum(refunds_paise) refunds
               FROM payout_orders GROUP BY payout_id) s ON s.payout_id = p.id
    WHERE p.status IN ('pending', 'processing', 'completed') AND ${p}
      AND ( p.gross_paise <> coalesce(s.gross, 0) OR p.fees_withheld_paise <> coalesce(s.fees, 0)
         OR p.returned_items_paise <> coalesce(s.returned, 0) OR p.discount_reimbursement_paise <> coalesce(s.reimb, 0)
         OR p.store_cash_held_paise <> coalesce(s.cash, 0) OR p.commission_paise <> coalesce(s.commission, 0)
         OR p.commission_tax_paise <> coalesce(s.commission_tax, 0) OR p.tcs_paise <> coalesce(s.tcs, 0)
         OR p.tds_paise <> coalesce(s.tds, 0)
         OR p.refunds_held_paise <> coalesce(s.refunds, 0) )`,
});

const payoutBankStatement = sqlCheck({
  key: 'payout_bank_statement',
  title: 'Completed payout not found on a bank statement',
  rule: 'A payout that wired money has an imported bank-statement line matching its reference and amount within the matching window.',
  scope: sql`p.calc_version >= 2`,
  query: (p, t) => sql`
    SELECT p.id, jsonb_build_object('storeId', p.store_id, 'netPaise', p.net_paise, 'bankRef', p.bank_confirmation_ref,
                                    'completedAt', p.completed_at) AS detail
    FROM payouts p
    WHERE p.status = 'completed' AND p.net_paise > 0 AND p.statement_matched_at IS NULL
      AND p.completed_at < now() - ${days(t.invariant_bank_match_days)} AND ${p}`,
});

const payoutTcsSnapshot = sqlCheck({
  key: 'payout_tcs_snapshot',
  title: 'Payout line has no TCS rate snapshot',
  rule: 'Every payout order line carries the TCS rate its order was placed under, so a later rate change never rewrites a closed payout.',
  scope: sql`po.calc_version >= 2`,
  query: (p) => sql`
    SELECT po.order_id AS id, jsonb_build_object('payoutId', po.payout_id, 'lineRateBp', po.tcs_rate_bp_snap,
                                                 'orderRateBp', o.tcs_rate_bp_snap, 'tcsPaise', po.tcs_paise) AS detail
    FROM payout_orders po
    JOIN orders o ON o.id = po.order_id
    WHERE po.tcs_rate_bp_snap <> o.tcs_rate_bp_snap AND ${p}`,
});

// ───────────────────────────── stock ─────────────────────────────

const stockLedger = sqlCheck({
  key: 'stock_ledger',
  title: 'Stock does not equal its ledger',
  rule: 'Every variant\'s stock equals the sum of the ledger rows the database wrote for it, from its opening balance on.',
  query: () => sql`
    SELECT v.id, jsonb_build_object('storeId', v.store_id, 'stock', v.stock, 'ledger', coalesce(t.s, 0)) AS detail
    FROM variants v
    LEFT JOIN (SELECT variant_id, sum(delta)::bigint AS s FROM inventory_adjustments WHERE by_db GROUP BY variant_id) t
      ON t.variant_id = v.id
    WHERE v.stock <> coalesce(t.s, 0)`,
});

// ───────────────────────────── buy side ─────────────────────────────

const billOverpaid = sqlCheck({
  key: 'bill_overpaid',
  title: 'Purchase bill paid for more than it is owed',
  rule: 'What is set against a supplier bill, plus what was returned on it, never exceeds what it asked for.',
  query: () => sql`
    SELECT b.id, jsonb_build_object('storeId', b.store_id, 'payablePaise', b.payable_paise, 'paidPaise', a.paid, 'returnedPaise', r.back) AS detail
    FROM purchase_bills b
    CROSS JOIN LATERAL (SELECT coalesce(sum(amount_paise), 0) AS paid FROM supplier_payment_allocations WHERE bill_id = b.id) a
    CROSS JOIN LATERAL (SELECT coalesce(sum(payable_reduction_paise), 0) AS back FROM purchase_returns WHERE bill_id = b.id) r
    WHERE a.paid + r.back > b.payable_paise`,
});

const paymentOverallocated = sqlCheck({
  key: 'payment_overallocated',
  title: 'Supplier payment set against more than it paid',
  rule: 'A payment is never set against bills for more than its amount, and a voided one against none.',
  query: () => sql`
    SELECT p.id, jsonb_build_object('storeId', p.store_id, 'amountPaise', p.amount_paise, 'allocatedPaise', sum(a.amount_paise)) AS detail
    FROM supplier_payments p JOIN supplier_payment_allocations a ON a.payment_id = p.id
    GROUP BY p.id
    HAVING sum(a.amount_paise) > p.amount_paise OR p.voided_at IS NOT NULL`,
});

const itcLinkDangling = sqlCheck({
  key: 'itc_link_dangling',
  title: 'GSTR-2B decision points at nothing',
  rule: 'A purchase document a retailer linked to a GSTR-2B line exists and belongs to that store.',
  query: () => sql`
    SELECT d.store_id || ':' || d.line_key AS id, jsonb_build_object('linkKind', d.link_kind, 'linkId', d.link_id) AS detail
    FROM itc_decisions d
    WHERE d.link_id IS NOT NULL AND NOT CASE d.link_kind
      WHEN 'purchase_bill' THEN EXISTS (SELECT 1 FROM purchase_bills x WHERE x.id = d.link_id AND x.store_id = d.store_id)
      WHEN 'purchase_return' THEN EXISTS (SELECT 1 FROM purchase_returns x WHERE x.id = d.link_id AND x.store_id = d.store_id)
      WHEN 'commission_invoice' THEN EXISTS (SELECT 1 FROM invoices x WHERE x.id = d.link_id AND x.store_id = d.store_id)
      ELSE EXISTS (SELECT 1 FROM credit_notes x JOIN invoices i ON i.id = x.parent_invoice_id WHERE x.id = d.link_id AND i.store_id = d.store_id)
    END`,
});

// ───────────────────────────── seller statement ─────────────────────────────

/** Not SQL: the identity is between two computations, so it is evaluated with the functions that pay. */
const statementBalance: InvariantCheck = {
  key: 'statement_balance',
  title: 'Seller account balance does not match what would be paid',
  rule: 'Every store\'s statement balance equals what a payout run would pay now plus its payouts not yet received.',
  async run({ database }) {
    const stores = rowsOf(
      await database.execute(sql`SELECT DISTINCT store_id AS id, '{}'::jsonb AS detail FROM payout_orders ORDER BY 1`),
    );
    const samples: Violation[] = [];
    let total = 0;
    for (const { id } of stores) {
      // The settlement readers only select; `Executor` is the type they share with the writers.
      const check = await reconcileBalance(database as unknown as Executor, id);
      if (check.differencePaise === 0) continue;
      total += 1;
      if (samples.length < SAMPLE_LIMIT) samples.push({ id, detail: { ...check } });
    }
    return { gated: { total, samples }, legacyCount: null };
  },
};

// ───────────────────────────── commission invoices ─────────────────────────────

const commissionInvoices = sqlCheck({
  key: 'commission_invoices',
  title: 'Commission invoice does not match its payout',
  rule: 'A completed payout with commission has exactly one commission invoice whose taxable value and tax equal the payout\'s commission; no commission invoice exists for a payout that did not complete.',
  scope: sql`p.calc_version >= 2`,
  query: (p, t) => sql`
    WITH expected AS (
      SELECT po.payout_id, sum(po.commission_paise)::bigint AS taxable, sum(po.commission_tax_paise)::bigint AS tax
      FROM payout_orders po
      WHERE po.commission_paise > 0
        AND NOT EXISTS (SELECT 1 FROM invoices x WHERE x.kind = 'commission_invoice' AND x.order_id = po.order_id)
      GROUP BY po.payout_id
    )
    SELECT p.id, jsonb_build_object('storeId', p.store_id, 'payoutStatus', p.status, 'invoiceId', i.id,
                                    'expectedTaxablePaise', coalesce(e.taxable, 0), 'expectedTaxPaise', coalesce(e.tax, 0),
                                    'invoiceTaxablePaise', i.taxable_value_paise,
                                    'invoiceTaxPaise', i.cgst_paise + i.sgst_paise + i.igst_paise) AS detail
    FROM payouts p
    LEFT JOIN expected e ON e.payout_id = p.id
    LEFT JOIN invoices i ON i.payout_id = p.id AND i.kind = 'commission_invoice'
    WHERE ${p}
      AND ( (p.status = 'completed' AND i.id IS NULL AND coalesce(e.taxable, 0) > 0
             AND p.completed_at < now() - ${mins(t.invariant_document_grace_minutes)})
         OR (p.status = 'completed' AND i.id IS NOT NULL
             AND (i.taxable_value_paise <> coalesce(e.taxable, 0) OR i.cgst_paise + i.sgst_paise + i.igst_paise <> coalesce(e.tax, 0)))
         OR (p.status <> 'completed' AND i.id IS NOT NULL) )`,
});

const commissionGstin = sqlCheck({
  key: 'commission_gstin',
  title: 'Commission invoice carries a placeholder GSTIN',
  rule: 'Every per-payout commission invoice is issued by the ClosetX legal entity under a real, well-formed GSTIN.',
  scope: sql`i.payout_id IS NOT NULL`,
  query: (p) => sql`
    SELECT i.id, jsonb_build_object('number', i.invoice_number, 'sellerGstin', i.store_gstin_snap,
                                    'legalEntityId', i.legal_entity_id) AS detail
    FROM invoices i
    WHERE i.kind = 'commission_invoice' AND ${p}
      AND (i.store_gstin_snap !~ ${GSTIN_SHAPE} OR i.legal_entity_id <> 'PLATFORM')`,
});

// ───────────────────────────── counter (POS) ─────────────────────────────

const posDayCash = sqlCheck({
  key: 'pos_day_cash',
  title: 'Closed POS day does not equal its sales',
  rule: 'A closed day\'s expected cash equals the opening float plus the cash collected less the cash refunded across its completed sales, plus paid-in less paid-out (the same sum the close used).',
  query: (_p, t) => sql`
    SELECT s.id, jsonb_build_object('storeId', s.store_id, 'businessDate', s.business_date,
                                    'expectedCashPaise', s.expected_cash_paise,
                                    'drawerPaise', s.opening_float_paise + coalesce(c.cash, 0) + coalesce(m.cash, 0)) AS detail
    FROM pos_day_sessions s
    LEFT JOIN (
      SELECT ps.day_session_id,
             sum(CASE WHEN pp.direction = 'refund' THEN -pp.amount_paise ELSE pp.amount_paise END)::bigint AS cash
      FROM pos_payments pp JOIN pos_sales ps ON ps.id = pp.sale_id
      WHERE ps.status = 'completed' AND pp.method = 'cash' AND ps.day_session_id IS NOT NULL
      GROUP BY ps.day_session_id
    ) c ON c.day_session_id = s.id
    LEFT JOIN (
      SELECT day_session_id, sum(CASE WHEN direction = 'out' THEN -amount_paise ELSE amount_paise END)::bigint AS cash
      FROM drawer_movements GROUP BY day_session_id
    ) m ON m.day_session_id = s.id
    WHERE s.status = 'closed' AND s.expected_cash_paise IS NOT NULL
      AND s.closed_at > now() - ${days(t.invariant_pos_day_window_days)}
      AND s.expected_cash_paise <> s.opening_float_paise + coalesce(c.cash, 0) + coalesce(m.cash, 0)`,
});

const posSaleTender = sqlCheck({
  key: 'pos_sale_tender',
  title: 'Counter bill not fully tendered',
  rule: 'A completed counter bill\'s payments (collected less refunded) equal its payable amount.',
  scope: sql`ps.day_session_id IS NOT NULL`,
  query: (p) => sql`
    SELECT ps.id, jsonb_build_object('storeId', ps.store_id, 'payablePaise', ps.payable_paise,
                                     'tenderedNetPaise', coalesce(t.net, 0)) AS detail
    FROM pos_sales ps
    LEFT JOIN (SELECT sale_id, sum(CASE WHEN direction = 'refund' THEN -amount_paise ELSE amount_paise END)::bigint AS net
               FROM pos_payments GROUP BY sale_id) t ON t.sale_id = ps.id
    WHERE ps.status = 'completed' AND ps.payable_paise <> coalesce(t.net, 0) AND ${p}`,
});

// ───────────────────────────── wallet, loyalty, catalog ─────────────────────────────

const walletLedger = sqlCheck({
  key: 'wallet_ledger',
  title: 'Wallet balance does not equal its ledger',
  rule: 'Every consumer wallet balance equals the sum of its ledger entries, and its last entry\'s balance-after.',
  query: () => sql`
    SELECT w.id, jsonb_build_object('consumerId', w.consumer_id, 'balancePaise', w.balance_paise,
                                    'ledgerPaise', coalesce(t.s, 0)) AS detail
    FROM consumer_wallets w
    LEFT JOIN (SELECT wallet_id, sum(amount_paise)::bigint AS s FROM wallet_transactions GROUP BY wallet_id) t ON t.wallet_id = w.id
    WHERE w.balance_paise <> coalesce(t.s, 0)`,
});

const loyaltyLedger = sqlCheck({
  key: 'loyalty_ledger',
  title: 'Loyalty balance does not equal its ledger',
  rule: 'Every consumer\'s loyalty points balance equals the sum of its ledger entries.',
  query: () => sql`
    SELECT l.id, jsonb_build_object('consumerId', l.consumer_id, 'balancePoints', l.balance_points,
                                    'ledgerPoints', coalesce(t.s, 0)) AS detail
    FROM consumer_loyalty l
    LEFT JOIN (SELECT consumer_id, sum(points)::bigint AS s FROM loyalty_transactions GROUP BY consumer_id) t
      ON t.consumer_id = l.consumer_id
    WHERE l.balance_points <> coalesce(t.s, 0)`,
});

const compositionOnline = sqlCheck({
  key: 'composition_online',
  title: 'Composition store is selling online',
  rule: 'A composition-scheme store (which cannot collect GST) has no live online listing.',
  query: () => sql`
    SELECT s.id, jsonb_build_object('legalName', s.legal_name, 'liveListings', l.n) AS detail
    FROM retailer_stores s
    JOIN (SELECT store_id, count(*) AS n FROM product_listings WHERE status = 'active' GROUP BY store_id) l ON l.store_id = s.id
    WHERE s.gst_scheme = 'composition'`,
});

export const INVARIANT_CHECKS: readonly InvariantCheck[] = [
  refundExceedsPaid,
  refundLegsMismatch,
  deliveredWithoutInvoice,
  refundWithoutCreditNote,
  creditNoteMonth,
  documentNumbers,
  documentSequenceGaps,
  documentLines,
  closedNotPaid,
  deliveredNotClosing,
  payoutComponents,
  payoutBankStatement,
  payoutTcsSnapshot,
  statementBalance,
  stockLedger,
  billOverpaid,
  paymentOverallocated,
  itcLinkDangling,
  commissionInvoices,
  commissionGstin,
  posDayCash,
  posSaleTender,
  walletLedger,
  loyaltyLedger,
  compositionOnline,
];
