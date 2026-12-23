/** The store's own documents that a GSTR-2B can list: registered suppliers' bills and returns, and ClosetX's. */
import { sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { PLATFORM_ENTITY_ID } from '@/shared/platform-entity.js';
import { normalizeBillNo } from '@/shared/purchases/bill-math.js';
import { istDayRange, istFiscalYear } from '@/shared/time/ist.js';
import type { BookDoc, BookKind, Heads } from './match.js';

type Row = Record<string, string | boolean | null>;
const HEAD_COLUMNS = ['taxable', 'igst', 'cgst', 'sgst', 'cess'] as const;
const heads = (r: Row, prefix: string): Heads => {
  const [taxablePaise, igstPaise, cgstPaise, sgstPaise, cessPaise] = HEAD_COLUMNS.map((c) => Number(r[`${prefix}${c}`]));
  return { taxablePaise: taxablePaise!, igstPaise: igstPaise!, cgstPaise: cgstPaise!, sgstPaise: sgstPaise!, cessPaise: cessPaise! };
};

/**
 * Sums of a set of bill (or return) lines: everything, then only what may be claimed now (`c_`). `a` is the
 * table holding the amounts, `l` the bill line that says whether input credit applies.
 */
const lineSums = sql.raw(
  ['taxable', 'igst', 'cgst', 'sgst', 'cess']
    .flatMap((c) => [
      `coalesce(sum(a.${c}_paise), 0)::bigint AS ${c}`,
      `coalesce(sum(a.${c}_paise) FILTER (WHERE l.itc_status = 'eligible'), 0)::bigint AS c_${c}`,
    ])
    .join(', '),
);

export async function loadBookDocs(storeId: string): Promise<BookDoc[]> {
  // Gross, as the supplier reported them: a fully returned bill is still a bill, and its return is a note.
  const bills = await db.execute(sql`
    SELECT 'purchase_bill' AS kind, b.id, b.supplier_gstin AS ctin, b.supplier_name AS name, b.supplier_bill_no AS doc_no,
           b.bill_date AS doc_date, false AS credit_note, bool_or(l.itc_status = 'deferred') AS deferred, ${lineSums}
    FROM purchase_bills b JOIN purchase_bill_lines l ON l.bill_id = b.id JOIN purchase_bill_lines a ON a.id = l.id
    WHERE b.store_id = ${storeId} AND b.status IN ('posted', 'reversed') AND b.supplier_gstin IS NOT NULL
    GROUP BY b.id`);
  const returns = await db.execute(sql`
    SELECT 'purchase_return' AS kind, r.id, b.supplier_gstin AS ctin, b.supplier_name AS name,
           coalesce(r.supplier_note_no, r.number) AS doc_no, r.supplier_note_no IS NULL AS unnumbered,
           coalesce(r.supplier_note_date, r.return_date) AS doc_date, true AS credit_note,
           bool_or(l.itc_status = 'deferred') AS deferred, ${lineSums}
    FROM purchase_returns r
    JOIN purchase_bills b ON b.id = r.bill_id
    JOIN purchase_return_lines a ON a.return_id = r.id
    JOIN purchase_bill_lines l ON l.id = a.bill_line_id
    WHERE r.store_id = ${storeId} AND b.supplier_gstin IS NOT NULL
    GROUP BY r.id, b.id`);
  const commission = await db.execute(sql`
    SELECT 'commission_invoice' AS kind, i.id, i.store_gstin_snap AS ctin, i.store_legal_name_snap AS name, i.invoice_number AS doc_no,
           to_char(i.issued_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS doc_date, false AS credit_note, false AS deferred,
           i.taxable_value_paise AS taxable, i.igst_paise AS igst, i.cgst_paise AS cgst, i.sgst_paise AS sgst, 0 AS cess
    FROM invoices i
    WHERE i.store_id = ${storeId} AND i.legal_entity_id = ${PLATFORM_ENTITY_ID} AND i.kind = 'commission_invoice' AND i.status = 'issued'
    UNION ALL
    SELECT 'commission_note', n.id, i.store_gstin_snap, i.store_legal_name_snap, n.credit_note_number,
           to_char(n.issued_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD'), true, false,
           sum(nl.taxable_value_paise), sum(nl.igst_paise), sum(nl.cgst_paise), sum(nl.sgst_paise), 0
    FROM credit_notes n JOIN invoices i ON i.id = n.parent_invoice_id JOIN credit_note_lines nl ON nl.credit_note_id = n.id
    WHERE i.store_id = ${storeId} AND i.legal_entity_id = ${PLATFORM_ENTITY_ID} AND i.kind = 'commission_invoice' AND i.status = 'issued'
    GROUP BY n.id, i.id`);

  return ([...bills.rows, ...returns.rows, ...commission.rows] as Row[]).map((r) => {
    const docNo = String(r.doc_no ?? '');
    const docDate = String(r.doc_date);
    const gross = heads(r, '');
    return {
      kind: r.kind as BookKind,
      id: String(r.id),
      ctin: String(r.ctin),
      supplierName: String(r.name ?? ''),
      docNo,
      docNoNorm: r.unnumbered ? null : normalizeBillNo(docNo) || null,
      fiscalYear: istFiscalYear(istDayRange(docDate).start),
      docDate,
      creditNote: Boolean(r.credit_note),
      deferred: Boolean(r.deferred),
      claimable: r.c_taxable === undefined ? gross : heads(r, 'c_'),
      ...gross,
    };
  });
}
