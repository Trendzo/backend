/**
 * Profit and loss, lite: a report over documents that already exist; nothing is posted or stored.
 *
 * Sales and their cost come from the same invoice and credit-note lines on the same dates, so revenue and its
 * cost can never fall in different periods. A sale whose cost was not known when it was made is shown apart
 * and kept out of the margin, never counted as free.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { orderItemCosts, orderItems, posSaleItemCosts, posSaleItems, variantCosts, variants } from '@/db/schema/index.js';
import { loadDocumentLines, type GstScope } from '@/shared/invoicing/gstr1.js';
import { PLATFORM_ENTITY_ID } from '@/shared/platform-entity.js';
import { loadStore } from '@/shared/purchases/bill-context.js';
import { expenseTotals } from '@/shared/purchases/ledger.js';
import { istDayRange } from '@/shared/time/ist.js';

/** One sold (positive) or returned (negative) line. */
type Movement = {
  itemKey: string | null;
  document: string;
  date: Date;
  units: number;
  salesPaise: number;
};

export type Margin = { units: number; salesPaise: number; cogsPaise: number; marginPaise: number; uncostedSalesPaise: number; uncostedUnits: number };
const emptyMargin = (): Margin => ({ units: 0, salesPaise: 0, cogsPaise: 0, marginPaise: 0, uncostedSalesPaise: 0, uncostedUnits: 0 });

function add(into: Margin, m: Movement, unitCost: number | undefined) {
  into.units += m.units;
  into.salesPaise += m.salesPaise;
  // A line with no goods behind it (a delivery charge) has no cost to know.
  if (m.itemKey === null) into.marginPaise += m.salesPaise;
  else if (unitCost === undefined) {
    into.uncostedSalesPaise += m.salesPaise;
    into.uncostedUnits += m.units;
  } else {
    into.cogsPaise += m.units * unitCost;
    into.marginPaise += m.salesPaise - m.units * unitCost;
  }
}

async function movements(scope: GstScope, start: Date, end: Date): Promise<Movement[]> {
  const { invoiceRows, noteRows } = await loadDocumentLines({ scope, start, end });
  const keyOf = (l: { orderItemId: string | null; posSaleItemId: string | null }) => l.orderItemId ?? l.posSaleItemId;
  const goods = (l: { orderItemId: string | null; posSaleItemId: string | null }, qty: number) => (keyOf(l) ? qty : 0);
  return [
    ...invoiceRows.map(({ inv, line }) => ({
      itemKey: keyOf(line),
      document: inv.invoiceNumber,
      date: inv.issuedAt!,
      units: goods(line, line.qty),
      salesPaise: line.taxableValuePaise,
    })),
    ...noteRows.map(({ cn, cnl, line, inv }) => ({
      itemKey: keyOf(line),
      document: inv.invoiceNumber,
      date: cn.issuedAt!,
      units: -goods(line, cnl.qty),
      salesPaise: -cnl.taxableValuePaise,
    })),
  ];
}

/** Per sold item: its cost at the time of sale (when known) and which product it was. */
async function itemFacts(keys: string[]) {
  const facts = new Map<string, { listingId: string; name: string; unitCost: number | undefined }>();
  if (keys.length === 0) return facts;
  const rows = [];
  // In slices: a year's sales would exceed the bind-parameter limit of one statement.
  for (let at = 0; at < keys.length; at += 5_000) {
    const slice = keys.slice(at, at + 5_000);
    rows.push(
    ...(await db
      .select({ id: orderItems.id, listingId: orderItems.listingId, name: orderItems.listingNameSnap, cost: orderItemCosts.unitCostPaise })
      .from(orderItems)
      .leftJoin(orderItemCosts, eq(orderItemCosts.orderItemId, orderItems.id))
      .where(inArray(orderItems.id, slice))),
    ...(await db
      .select({ id: posSaleItems.id, listingId: posSaleItems.listingId, name: posSaleItems.listingNameSnap, cost: posSaleItemCosts.unitCostPaise })
      .from(posSaleItems)
      .leftJoin(posSaleItemCosts, eq(posSaleItemCosts.posSaleItemId, posSaleItems.id))
      .where(inArray(posSaleItems.id, slice))),
    );
  }
  for (const r of rows) facts.set(r.id, { listingId: r.listingId, name: r.name, unitCost: r.cost ?? undefined });
  return facts;
}

/** Cost of counter returns that did not go back on the shelf: the sale is reversed, the goods are lost. */
async function writtenOff(storeId: string, start: Date, end: Date): Promise<number> {
  const res = await db.execute(sql`
    SELECT coalesce(sum(r.qty * c.unit_cost_paise), 0)::bigint AS lost
    FROM pos_return_lines r
    JOIN pos_sales s ON s.id = r.return_sale_id
    JOIN pos_sale_item_costs c ON c.pos_sale_item_id = r.original_sale_item_id
    WHERE s.store_id = ${storeId} AND NOT r.restock
      AND s.created_at >= ${start.toISOString()} AND s.created_at < ${end.toISOString()}`);
  return Number((res.rows[0] as { lost: string }).lost);
}

/** ClosetX's commission and fees before GST (with GST for a composition dealer, who cannot claim it back). */
async function platformFees(storeId: string, start: Date, end: Date, composition: boolean): Promise<number> {
  const amount = sql.raw(composition ? 'line_total_paise' : 'taxable_value_paise');
  const res = await db.execute(sql`
    SELECT coalesce((SELECT sum(l.${amount}) FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
             WHERE i.store_id = ${storeId} AND i.legal_entity_id = ${PLATFORM_ENTITY_ID} AND i.kind = 'commission_invoice'
               AND i.status = 'issued' AND i.issued_at >= ${start.toISOString()} AND i.issued_at < ${end.toISOString()}), 0)
         - coalesce((SELECT sum(nl.${amount}) FROM credit_note_lines nl
             JOIN credit_notes n ON n.id = nl.credit_note_id JOIN invoices i ON i.id = n.parent_invoice_id
             WHERE i.store_id = ${storeId} AND i.legal_entity_id = ${PLATFORM_ENTITY_ID} AND i.kind = 'commission_invoice'
               AND i.status = 'issued' AND n.issued_at >= ${start.toISOString()} AND n.issued_at < ${end.toISOString()}), 0) AS fees`);
  return Number((res.rows[0] as { fees: string }).fees);
}

/** What is on the shelf, at cost; units of products with no cost are counted, not valued. */
async function stockValue(storeId: string) {
  const [row] = await db
    .select({
      valuePaise: sql<number>`coalesce(sum(${variants.stock} * ${variantCosts.costPaise}), 0)::bigint`,
      units: sql<number>`coalesce(sum(${variants.stock}), 0)::int`,
      uncostedUnits: sql<number>`coalesce(sum(${variants.stock}) FILTER (WHERE ${variantCosts.costPaise} IS NULL), 0)::int`,
    })
    .from(variants)
    .leftJoin(variantCosts, eq(variantCosts.variantId, variants.id))
    .where(and(eq(variants.storeId, storeId), sql`${variants.stock} > 0`));
  return { valuePaise: Number(row!.valuePaise), units: row!.units, uncostedUnits: row!.uncostedUnits };
}

const ROWS = 200;

export async function profitReport(storeId: string, from: string, to: string) {
  const start = istDayRange(from).start;
  const end = istDayRange(to).end;
  const store = await loadStore(db, storeId);
  const composition = store.gstScheme === 'composition';
  const moved = await movements({ kind: 'seller', storeId }, start, end);
  const items = await itemFacts([...new Set(moved.flatMap((m) => (m.itemKey ? [m.itemKey] : [])))]);

  const total = emptyMargin();
  const products = new Map<string, Margin & { listingId: string; name: string }>();
  const sales = new Map<string, Margin & { document: string; date: string }>();
  for (const m of moved) {
    const item = m.itemKey ? items.get(m.itemKey) : undefined;
    add(total, m, item?.unitCost);
    if (item) {
      let p = products.get(item.listingId);
      if (!p) products.set(item.listingId, (p = { ...emptyMargin(), listingId: item.listingId, name: item.name }));
      add(p, m, item.unitCost);
    }
    let s = sales.get(m.document);
    if (!s) sales.set(m.document, (s = { ...emptyMargin(), document: m.document, date: m.date.toISOString() }));
    add(s, m, item?.unitCost);
  }

  const expenses = (await expenseTotals(db, storeId, from, to)).map((e) => ({
    category: e.category,
    // Input tax that cannot be claimed back is part of what was spent.
    paise: e.taxablePaise + (composition ? e.taxPaise : e.unclaimableTaxPaise),
  }));
  const expensesPaise = expenses.reduce((n, e) => n + e.paise, 0);
  const feesPaise = await platformFees(storeId, start, end, composition);
  const writeOffPaise = await writtenOff(storeId, start, end);
  return {
    from,
    to,
    netSalesPaise: total.salesPaise,
    uncostedSalesPaise: total.uncostedSalesPaise,
    cogsPaise: total.cogsPaise,
    grossMarginPaise: total.marginPaise,
    platformFeesPaise: feesPaise,
    expensesPaise,
    expenses,
    writeOffPaise,
    operatingProfitPaise: total.marginPaise - writeOffPaise - feesPaise - expensesPaise,
    units: total.units,
    uncostedUnits: total.uncostedUnits,
    stock: await stockValue(storeId),
    products: [...products.values()].sort((a, b) => b.salesPaise - a.salesPaise).slice(0, ROWS),
    sales: [...sales.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, ROWS),
  };
}
