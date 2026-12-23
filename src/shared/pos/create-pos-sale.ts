/**
 * Offline POS sale engine — the transactional boundary for counter billing.
 *
 * Mirrors shared/orders/place-order.ts, but a counter sale settles INSTANTLY: instead of
 * reserving stock it DECREMENTS `variants.stock` outright (CAS-guarded so it can never oversell
 * against online holds), records the cash collected, and issues a GST tax invoice in one txn.
 *
 *   completePosSale  — ring up + settle (optionally finalising a parked bill).
 *   holdPosSale      — park a bill (no stock movement, no invoice).
 *   voidPosSale      — reverse a completed sale same-day (restock + credit note).
 *   createPosReturn  — return/exchange against a prior sale (restock + refund + credit note).
 *   quotePosSale     — server-authoritative totals preview (no writes).
 */
import { sellerIdentity, sellerStateCode } from '@/shared/store/seller-identity.js';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { setStockContext } from '@/shared/inventory/stock-context.js';
import type { db as Db } from '@/db/client.js';
import { recordAudit } from '@/shared/audit.js';
import { casStatus } from '@/shared/db/cas.js';
import type { DbOrTx, Tx } from '@/shared/db/executor.js';
import {
  invoices,
  posPayments,
  posReturnLines,
  posSaleItems,
  posSales,
  retailerAccounts,
  retailerStores,
  variants,
} from '@/db/schema/index.js';
import { snapshotSaleCosts } from '@/shared/inventory/cost.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { counterCreditPicks, insertCreditNote } from '@/shared/invoicing/credit-note.js';
import { allocateProportional, proRataShare } from '@/shared/money/allocate.js';
import {
  posTaxSplitFor,
  pricePosSale,
  type PosPricing,
  type PosPricingMode,
  type PricingVariant,
} from './pricing.js';
import { insertPosInvoice } from './pos-invoice.js';
import { resolveCustomer, type PosCustomerInput } from './customers.js';
import { takeOpenDay, type DaySession } from './day-session.js';
import { assertDrawerHas } from './drawer.js';
import { assertSameRequest, claimKey, requestHash } from './idempotency.js';

type Store = typeof retailerStores.$inferSelect;

export type PosLineInput = { variantId: string; qty: number; lineDiscountPaise?: number | undefined };
export type PosTenderInput = {
  method: 'cash' | 'card' | 'upi';
  amountPaise: number;
  tenderedPaise?: number | undefined;
  reference?: string | undefined;
};

// ───────────────────────── shared helpers ─────────────────────────

/** Merge duplicate variant lines (same variant scanned twice) into one, summing qty. */
function mergeLines(lines: PosLineInput[]): PosLineInput[] {
  const map = new Map<string, PosLineInput>();
  for (const l of lines) {
    const existing = map.get(l.variantId);
    if (existing) {
      existing.qty += l.qty;
      existing.lineDiscountPaise = (existing.lineDiscountPaise ?? 0) + (l.lineDiscountPaise ?? 0);
    } else {
      map.set(l.variantId, { ...l });
    }
  }
  return [...map.values()];
}

/** Load + validate a store for counter sales. */
async function loadActiveStore(database: DbOrTx, storeId: string): Promise<Store> {
  const store = await database.query.retailerStores.findFirst({
    where: eq(retailerStores.id, storeId),
  });
  if (!store) throw new AppError(404, ErrorCode.NotFound, 'Store not found');
  if (store.status !== 'active' && store.status !== 'paused') {
    throw new AppError(
      409,
      ErrorCode.OrderStoreUnavailable,
      `Store is not open for billing (status='${store.status}')`,
    );
  }
  return store;
}

/** Resolve variants for pricing: validate store ownership + active, build PricingVariant[]. */
async function resolvePricingVariants(
  database: DbOrTx,
  storeId: string,
  lines: PosLineInput[],
): Promise<{ pricing: PricingVariant[]; rows: VariantRow[] }> {
  if (lines.length === 0) throw AppError.validation('At least one item is required');
  const ids = lines.map((l) => l.variantId);
  const rows = (await database.query.variants.findMany({
    where: inArray(variants.id, ids),
    with: { listing: { with: { brand: true, category: true } } },
  })) as VariantRow[];
  if (rows.length !== new Set(ids).size) {
    throw new AppError(404, ErrorCode.NotFound, 'One or more items not found');
  }
  const pricing: PricingVariant[] = rows.map((v) => {
    if (v.listing.storeId !== storeId) {
      throw AppError.validation(`Item ${v.id} belongs to a different store`);
    }
    if (v.listing.status !== 'active') {
      throw new AppError(409, ErrorCode.InvalidState, `"${v.listing.name}" is not available for sale`);
    }
    if (!v.isActive) {
      throw new AppError(409, ErrorCode.InvalidState, `"${v.attributesLabel}" is not available for sale`);
    }
    // A zero price is "not priced yet" (a draft's placeholder), never a free item.
    if (v.pricePaise <= 0) {
      throw AppError.validation(`"${v.listing.name}" (${v.attributesLabel}) has no price`);
    }
    return {
      variantId: v.id,
      listingId: v.listing.id,
      unitMrpPaise: v.pricePaise,
      categorySlug: v.listing.category?.slug ?? null,
      listingNameSnap: v.listing.name,
      brandSnap: v.listing.brand?.name ?? null,
      categorySnap: v.listing.category?.label ?? null,
      attributesLabelSnap: v.attributesLabel,
      hsnSnap: v.listing.hsn,
      skuSnap: v.sku,
      barcodeSnap: v.barcode,
    };
  });
  return { pricing, rows };
}

type VariantRow = typeof variants.$inferSelect & {
  listing: {
    id: string;
    storeId: string;
    status: string;
    name: string;
    hsn: string | null;
    brand: { name: string } | null;
    category: { label: string; slug: string } | null;
  };
};

/**
 * Tender rules. Every leg is a real amount; cash may be handed over in a larger note (the change is given back);
 * card and UPI are paid exactly; the legs add up to the amount due.
 */
function validateTenders(tenders: PosTenderInput[], payablePaise: number): {
  tenderedPaise: number;
  changePaise: number;
} {
  let applied = 0;
  let tendered = 0;
  for (const t of tenders) {
    if (!Number.isInteger(t.amountPaise) || t.amountPaise <= 0) {
      throw AppError.validation('Every payment must be for more than zero');
    }
    const given = t.tenderedPaise ?? t.amountPaise;
    if (t.method === 'cash' ? given < t.amountPaise : given !== t.amountPaise) {
      throw AppError.validation(
        t.method === 'cash'
          ? 'The cash handed over is less than the cash payment'
          : `A ${t.method} payment is for the exact amount: there is no change to give`,
      );
    }
    applied += t.amountPaise;
    tendered += given;
  }
  if (applied !== payablePaise) {
    throw new AppError(
      400,
      ErrorCode.ValidationError,
      `Payments (${applied}) must equal the amount due (${payablePaise})`,
    );
  }
  return { tenderedPaise: tendered, changePaise: tendered - applied };
}

/** The tender rows of a sale or an exchange's collect leg. */
async function insertTenders(
  tx: Tx,
  saleId: string,
  direction: 'collect' | 'refund',
  tenders: PosTenderInput[],
): Promise<void> {
  for (const t of tenders) {
    await tx.insert(posPayments).values({
      id: newId(IdPrefix.PosPayment),
      saleId,
      method: t.method,
      direction,
      amountPaise: t.amountPaise,
      tenderedPaise: direction === 'collect' ? (t.tenderedPaise ?? null) : null,
      changePaise:
        direction === 'collect' && t.method === 'cash' ? Math.max(0, (t.tenderedPaise ?? t.amountPaise) - t.amountPaise) : 0,
      reference: t.reference ?? null,
    });
  }
}

// ───────────────────────── quote (no writes) ─────────────────────────

export type QuoteResult = PosPricing & {
  lines: (PosPricing['lines'][number] & { availableQty: number })[];
};

export async function quotePosSale(
  database: typeof Db,
  input: {
    storeId: string;
    lines: PosLineInput[];
    billDiscountPaise?: number;
    pricingMode?: PosPricingMode;
  },
): Promise<QuoteResult> {
  const lines = mergeLines(input.lines);
  const store = await loadActiveStore(database, input.storeId);
  const { pricing, rows } = await resolvePricingVariants(database, input.storeId, lines);
  const availableById = new Map(rows.map((v) => [v.id, v.stock - v.reserved]));
  const priced = pricePosSale({
    variants: pricing,
    lines,
    gstScheme: store.gstScheme,
    ...(input.billDiscountPaise !== undefined && { billDiscountPaise: input.billDiscountPaise }),
    ...(input.pricingMode !== undefined && { pricingMode: input.pricingMode }),
  });
  return {
    ...priced,
    lines: priced.lines.map((l) => ({ ...l, availableQty: availableById.get(l.variantId) ?? 0 })),
  };
}

// ───────────────────────── complete (settle) ─────────────────────────

export type CompletePosSaleInput = {
  storeId: string;
  cashierAccountId: string;
  idempotencyKey: string;
  /** When finalising a parked bill, the held sale row to reuse. */
  holdSaleId?: string;
  customer?: PosCustomerInput;
  pricingMode?: PosPricingMode;
  billDiscountPaise?: number;
  note?: string;
  lines: PosLineInput[];
  tenders: PosTenderInput[];
};

export type CompletePosSaleResult = {
  saleId: string;
  invoiceId: string;
  invoiceNumber: string;
  payablePaise: number;
  changePaise: number;
  alreadyExisted: boolean;
};

/** The answer to a request that already ran: what it answered the first time. */
async function replayOfSale(
  tx: Tx,
  existing: typeof posSales.$inferSelect,
  hash: string,
): Promise<CompletePosSaleResult> {
  assertSameRequest(existing, hash);
  if (existing.status !== 'completed' || existing.originalSaleId) {
    throw new AppError(409, ErrorCode.IdempotencyConflict, 'This idempotency key was already used for a different request');
  }
  const invoice = existing.invoiceId
    ? await tx.query.invoices.findFirst({ where: eq(invoices.id, existing.invoiceId), columns: { invoiceNumber: true } })
    : undefined;
  return {
    saleId: existing.id,
    invoiceId: existing.invoiceId ?? '',
    invoiceNumber: invoice?.invoiceNumber ?? '',
    payablePaise: existing.payablePaise,
    changePaise: existing.changePaise,
    alreadyExisted: true,
  };
}

export async function completePosSale(
  database: typeof Db,
  input: CompletePosSaleInput,
): Promise<CompletePosSaleResult> {
  const lines = mergeLines(input.lines);
  const store = await loadActiveStore(database, input.storeId);

  const cashier = await database.query.retailerAccounts.findFirst({
    where: eq(retailerAccounts.id, input.cashierAccountId),
  });
  if (!cashier || cashier.storeId !== store.id) {
    throw new AppError(403, ErrorCode.Forbidden, 'Cashier does not belong to this store');
  }

  const hash = requestHash({
    kind: 'sale',
    holdSaleId: input.holdSaleId,
    customer: input.customer,
    pricingMode: input.pricingMode,
    billDiscountPaise: input.billDiscountPaise,
    note: input.note,
    lines: [...lines].sort((a, b) => (a.variantId < b.variantId ? -1 : 1)),
    tenders: input.tenders,
  });

  return await database.transaction(async (tx) => {
    // Everything below is one unit under the request's key: a retry finds this sale, it does not make another.
    const prior = await claimKey(tx, store.id, input.idempotencyKey);
    if (prior) return await replayOfSale(tx, prior, hash);

    // The day must be open for as long as this sale is being written.
    const session = await takeOpenDay(tx, { storeId: store.id, accountId: input.cashierAccountId, now: new Date() });

    // A parked bill is taken under its row lock BEFORE any stock moves: of two tills finalising it, the second
    // waits here and then finds it no longer held.
    if (input.holdSaleId) {
      const [held] = await tx.select().from(posSales).where(eq(posSales.id, input.holdSaleId)).for('update');
      if (!held || held.storeId !== store.id) throw new AppError(404, ErrorCode.NotFound, 'Held bill not found');
      if (held.status !== 'held') throw new AppError(409, ErrorCode.InvalidState, 'Bill is no longer held');
    }

    const customer = await resolveCustomer(tx, store.id, input.customer);
    const { pricing } = await resolvePricingVariants(tx, store.id, lines);
    const priced = pricePosSale({
      variants: pricing,
      lines,
      gstScheme: store.gstScheme,
      taxSplitKind: posTaxSplitFor(sellerStateCode(store), customer.snap.gstin),
      ...(input.billDiscountPaise !== undefined && { billDiscountPaise: input.billDiscountPaise }),
      ...(input.pricingMode !== undefined && { pricingMode: input.pricingMode }),
    });
    if (priced.payablePaise <= 0) throw AppError.validation('There is nothing to pay on this bill');
    const { tenderedPaise, changePaise } = validateTenders(input.tenders, priced.payablePaise);

    // Reuse the parked bill row id when finalising a held bill; else mint a new sale id.
    const saleId = input.holdSaleId ?? newId(IdPrefix.PosSale);

    // Decrement shared stock atomically — never oversell against online reservations.
    await setStockContext(tx, {
      reason: 'pos_sale',
      actorKind: 'retailer',
      actorId: input.cashierAccountId,
      refKind: 'pos_sale',
      refId: saleId,
    });
    for (const l of lines) {
      const [updated] = await tx
        .update(variants)
        .set({ stock: sql`${variants.stock} - ${l.qty}` })
        .where(
          and(eq(variants.id, l.variantId), sql`${variants.stock} - ${variants.reserved} >= ${l.qty}`),
        )
        .returning({ stock: variants.stock });
      if (!updated) {
        throw new AppError(409, ErrorCode.OrderStockUnavailable, `Insufficient stock for one or more items`);
      }
    }

    const saleValues = {
      storeId: store.id,
      cashierAccountId: input.cashierAccountId,
      customerId: customer.customerId,
      status: 'completed' as const,
      daySessionId: session.id,
      note: input.note ?? null,
      customerNameSnap: customer.snap.name,
      customerPhoneSnap: customer.snap.phone,
      customerGstinSnap: customer.snap.gstin,
      customerAddressSnap: customer.snap.address,
      storeLegalNameSnap: store.legalName,
      storeGstinSnap: sellerIdentity(store).gstin,
      storeStateCodeSnap: sellerStateCode(store),
      storeAddressSnap: sellerIdentity(store).address,
      taxSplitKind: priced.taxSplitKind,
      pricingMode: input.pricingMode ?? ('tax_inclusive' as const),
      itemsGrossPaise: priced.itemsGrossPaise,
      lineDiscountPaise: priced.lineDiscountPaise,
      billDiscountPaise: priced.billDiscountPaise,
      taxableValuePaise: priced.taxableValuePaise,
      cgstPaise: priced.cgstPaise,
      sgstPaise: priced.sgstPaise,
      igstPaise: priced.igstPaise,
      taxPaise: priced.taxPaise,
      roundOffPaise: priced.roundOffPaise,
      payablePaise: priced.payablePaise,
      tenderedPaise,
      changePaise,
      idempotencyKey: input.idempotencyKey,
      requestHash: hash,
      completedAt: new Date(),
      updatedAt: new Date(),
    };

    if (input.holdSaleId) {
      await tx.delete(posSaleItems).where(eq(posSaleItems.saleId, input.holdSaleId));
      await casStatus(tx, posSales, input.holdSaleId, 'held', saleValues);
    } else {
      await tx.insert(posSales).values({ id: saleId, ...saleValues });
    }

    const saleItemIds = await insertSaleItems(tx, saleId, priced);
    await insertTenders(tx, saleId, 'collect', input.tenders);

    const { invoiceId, invoiceNumber } = await insertPosInvoice(tx, {
      saleId,
      store,
      customer: customer.snap,
      lines: priced.lines,
      saleItemIds,
      taxSplitKind: priced.taxSplitKind,
      cgstPaise: priced.cgstPaise,
      roundOffPaise: priced.roundOffPaise,
    });
    await tx.update(posSales).set({ invoiceId }).where(eq(posSales.id, saleId));

    return { saleId, invoiceId, invoiceNumber, payablePaise: priced.payablePaise, changePaise, alreadyExisted: false };
  });
}

// ───────────────────────── hold (park bill) ─────────────────────────

export async function holdPosSale(
  database: typeof Db,
  input: {
    storeId: string;
    cashierAccountId: string;
    idempotencyKey: string;
    customer?: PosCustomerInput;
    pricingMode?: PosPricingMode;
    billDiscountPaise?: number;
    note?: string;
    lines: PosLineInput[];
  },
): Promise<{ saleId: string; alreadyExisted: boolean }> {
  const lines = mergeLines(input.lines);
  const store = await loadActiveStore(database, input.storeId);
  const hash = requestHash({
    kind: 'hold',
    customer: input.customer,
    pricingMode: input.pricingMode,
    billDiscountPaise: input.billDiscountPaise,
    note: input.note,
    lines: [...lines].sort((a, b) => (a.variantId < b.variantId ? -1 : 1)),
  });

  return await database.transaction(async (tx) => {
    const prior = await claimKey(tx, store.id, input.idempotencyKey);
    if (prior) {
      assertSameRequest(prior, hash);
      return { saleId: prior.id, alreadyExisted: true };
    }
    const customer = await resolveCustomer(tx, store.id, input.customer);
    const { pricing } = await resolvePricingVariants(tx, store.id, lines);
    const priced = pricePosSale({
      variants: pricing,
      lines,
      gstScheme: store.gstScheme,
      taxSplitKind: posTaxSplitFor(sellerStateCode(store), customer.snap.gstin),
      ...(input.billDiscountPaise !== undefined && { billDiscountPaise: input.billDiscountPaise }),
      ...(input.pricingMode !== undefined && { pricingMode: input.pricingMode }),
    });

    const saleId = newId(IdPrefix.PosSale);
    await tx.insert(posSales).values({
      id: saleId,
      storeId: store.id,
      cashierAccountId: input.cashierAccountId,
      customerId: customer.customerId,
      status: 'held',
      note: input.note ?? null,
      customerNameSnap: customer.snap.name,
      customerPhoneSnap: customer.snap.phone,
      customerGstinSnap: customer.snap.gstin,
      customerAddressSnap: customer.snap.address,
      storeLegalNameSnap: store.legalName,
      storeGstinSnap: sellerIdentity(store).gstin,
      storeStateCodeSnap: sellerStateCode(store),
      storeAddressSnap: sellerIdentity(store).address,
      taxSplitKind: priced.taxSplitKind,
      pricingMode: input.pricingMode ?? 'tax_inclusive',
      itemsGrossPaise: priced.itemsGrossPaise,
      lineDiscountPaise: priced.lineDiscountPaise,
      billDiscountPaise: priced.billDiscountPaise,
      taxableValuePaise: priced.taxableValuePaise,
      cgstPaise: priced.cgstPaise,
      sgstPaise: priced.sgstPaise,
      igstPaise: priced.igstPaise,
      taxPaise: priced.taxPaise,
      roundOffPaise: priced.roundOffPaise,
      payablePaise: priced.payablePaise,
      idempotencyKey: input.idempotencyKey,
      requestHash: hash,
      heldAt: new Date(),
    });
    await insertSaleItems(tx, saleId, priced);
    return { saleId, alreadyExisted: false };
  });
}

// ───────────────────────── returned-qty accounting ─────────────────────────

type SaleItemRow = typeof posSaleItems.$inferSelect;
type SaleWithItems = typeof posSales.$inferSelect & { items: SaleItemRow[] };

/** Per ORIGINAL sale line: the units and the money already handed back by completed returns / exchanges. */
export type ReturnedByItem = Map<string, { qty: number; refundPaise: number }>;

export async function loadReturnedByItem(
  database: Pick<typeof Db, 'select'>,
  itemIds: string[],
): Promise<ReturnedByItem> {
  const out: ReturnedByItem = new Map();
  if (itemIds.length === 0) return out;
  const rows = await database
    .select({
      itemId: posReturnLines.originalSaleItemId,
      qty: sql<number>`coalesce(sum(${posReturnLines.qty}), 0)::int`,
      refundPaise: sql<number>`coalesce(sum(${posReturnLines.refundPaise}), 0)::int`,
    })
    .from(posReturnLines)
    .innerJoin(posSales, eq(posSales.id, posReturnLines.returnSaleId))
    .where(and(inArray(posReturnLines.originalSaleItemId, itemIds), eq(posSales.status, 'completed')))
    .groupBy(posReturnLines.originalSaleItemId);
  for (const r of rows) out.set(r.itemId, { qty: Number(r.qty), refundPaise: Number(r.refundPaise) });
  return out;
}

/**
 * Serialise returns/exchanges/voids on one sale: take its row lock so two concurrent
 * returns cannot both read "nothing returned yet" and each refund the same unit.
 */
async function lockSale(tx: Tx, saleId: string): Promise<void> {
  await tx.select({ id: posSales.id }).from(posSales).where(eq(posSales.id, saleId)).for('update');
}

type ReturnLineRequest = { originalSaleItemId: string; qty: number; restock?: boolean | undefined };
type ReturnLinePlan = { item: SaleItemRow; qty: number; refundPaise: number; restock: boolean };

/**
 * Validate requested return lines against what was SOLD and what has ALREADY come back, and price them.
 *  - line not on the sale -> 404; non-positive qty, or a single request asking for more than
 *    was sold (duplicate lines are summed) -> 422;
 *  - requested + already returned > sold -> 409 `pos_return_qty_exceeded` (the double-refund guard).
 * A line refunds its share of what the customer PAID for it (the rupee round-off included); the unit that completes
 * the line takes what is left, so any number of partial returns add up to the line to the paisa.
 * Pure: the quote and the real return both come through here.
 */
export function planReturn(
  lines: ReturnLineRequest[],
  itemById: Map<string, SaleItemRow>,
  returned: ReturnedByItem,
): { plans: ReturnLinePlan[]; refundPaise: number } {
  const requested = new Map<string, number>();
  for (const rl of lines) {
    const orig = itemById.get(rl.originalSaleItemId);
    if (!orig) throw new AppError(404, ErrorCode.NotFound, 'Return line not on original sale');
    if (rl.qty <= 0 || rl.qty > orig.qty) {
      throw AppError.validation('Return qty exceeds purchased qty');
    }
    requested.set(orig.id, (requested.get(orig.id) ?? 0) + rl.qty);
  }
  for (const [itemId, want] of requested) {
    const orig = itemById.get(itemId)!;
    if (want > orig.qty) throw AppError.validation('Return qty exceeds purchased qty');
    const already = returned.get(itemId)?.qty ?? 0;
    if (already + want > orig.qty) {
      const returnable = Math.max(0, orig.qty - already);
      throw new AppError(
        409,
        ErrorCode.PosReturnQtyExceeded,
        `Cannot return ${want} x ${orig.listingNameSnap} (${orig.attributesLabelSnap}): ` +
          `${already} of ${orig.qty} already returned, only ${returnable} left to return`,
        {
          originalSaleItemId: itemId,
          soldQty: orig.qty,
          returnedQty: already,
          returnableQty: returnable,
          requestedQty: want,
        },
      );
    }
  }
  const running = new Map([...returned].map(([k, v]) => [k, { ...v }]));
  const plans: ReturnLinePlan[] = lines.map((rl) => {
    const item = itemById.get(rl.originalSaleItemId)!;
    const done = running.get(item.id) ?? { qty: 0, refundPaise: 0 };
    const refundPaise = proRataShare(item.linePayablePaise, item.qty, rl.qty, done.qty, done.refundPaise);
    running.set(item.id, { qty: done.qty + rl.qty, refundPaise: done.refundPaise + refundPaise });
    return { item, qty: rl.qty, refundPaise, restock: rl.restock !== false };
  });
  return { plans, refundPaise: plans.reduce((s, p) => s + p.refundPaise, 0) };
}

/** What returning these lines would refund, with no writes: the figure the till shows before it asks for tenders. */
export async function quotePosReturn(
  database: typeof Db,
  input: { storeId: string; originalSaleId: string; lines: ReturnLineRequest[] },
): Promise<{ refundPaise: number; lines: { originalSaleItemId: string; qty: number; refundPaise: number }[] }> {
  const original = await database.query.posSales.findFirst({
    where: and(eq(posSales.id, input.originalSaleId), eq(posSales.storeId, input.storeId)),
    with: { items: true },
  });
  if (!original) throw new AppError(404, ErrorCode.NotFound, 'Original sale not found');
  if (original.status !== 'completed') {
    throw new AppError(409, ErrorCode.InvalidState, 'Can only return against a completed sale');
  }
  const returned = await loadReturnedByItem(database, original.items.map((i) => i.id));
  const { plans, refundPaise } = planReturn(input.lines, new Map(original.items.map((i) => [i.id, i])), returned);
  return {
    refundPaise,
    lines: plans.map((p) => ({ originalSaleItemId: p.item.id, qty: p.qty, refundPaise: p.refundPaise })),
  };
}

/**
 * Take lines of a completed sale back, inside the caller's transaction: price them, put the stock back, and issue
 * the credit note against the original invoice (same split, round-off settled to what is refunded). Used by return,
 * exchange and void, which differ only in what they do with the money and the sale rows.
 */
async function reverseOriginal(
  tx: Tx,
  input: {
    original: SaleWithItems;
    lines: ReturnLineRequest[];
    actorId: string;
    restockReason: 'pos_return_restock' | 'pos_void_restock';
    refId: string;
    creditReason: string;
  },
) {
  const { original } = input;
  if (!original.invoiceId) {
    throw new AppError(409, ErrorCode.InvalidState, 'This sale has no invoice, so it cannot be reversed here');
  }
  const itemById = new Map(original.items.map((i) => [i.id, i]));
  const returned = await loadReturnedByItem(tx, original.items.map((i) => i.id));
  const { plans, refundPaise } = planReturn(input.lines, itemById, returned);

  await setStockContext(tx, {
    reason: input.restockReason,
    actorKind: 'retailer',
    actorId: input.actorId,
    refKind: 'pos_sale',
    refId: input.refId,
  });
  for (const p of plans) {
    if (!p.restock) continue;
    await tx
      .update(variants)
      .set({ stock: sql`${variants.stock} + ${p.qty}` })
      .where(eq(variants.id, p.item.variantId));
  }

  const perItem = new Map<string, number>();
  for (const p of plans) perItem.set(p.item.id, (perItem.get(p.item.id) ?? 0) + p.qty);
  const credit = await insertCreditNote(tx, {
    parentInvoiceId: original.invoiceId,
    reason: input.creditReason,
    issuedAt: new Date(),
    picks: await counterCreditPicks(
      tx,
      original.invoiceId,
      [...perItem].map(([saleItemId, qty]) => ({ saleItemId, qty })),
    ),
    settledTotalPaise: refundPaise,
  });
  return { plans, refundPaise, credit };
}

/**
 * Where a refund may go. By default the money goes back by the method it came in (per method, counting what earlier
 * returns of the sale already sent back), and cash goes out only if the drawer holds it. A manager can lift both.
 */
async function assertRefundAllowed(
  tx: Tx,
  input: {
    session: DaySession;
    originalSaleId: string;
    tenders: PosTenderInput[];
    canOverride: boolean;
  },
): Promise<void> {
  if (input.canOverride || input.tenders.length === 0) return;
  const legs = await tx
    .select({
      method: posPayments.method,
      direction: posPayments.direction,
      returnOf: posSales.originalSaleId,
      total: sql<number>`coalesce(sum(${posPayments.amountPaise}), 0)::int`,
    })
    .from(posPayments)
    .innerJoin(posSales, eq(posSales.id, posPayments.saleId))
    .where(
      and(
        eq(posSales.status, 'completed'),
        or(eq(posSales.id, input.originalSaleId), eq(posSales.originalSaleId, input.originalSaleId)),
      ),
    )
    .groupBy(posPayments.method, posPayments.direction, posSales.originalSaleId);
  const room = new Map<string, number>();
  for (const l of legs) {
    // The original sale's own collections are what came in; every refund leg of it or of its returns went out.
    if (l.direction === 'collect' && l.returnOf === null) room.set(l.method, (room.get(l.method) ?? 0) + l.total);
    if (l.direction === 'refund') room.set(l.method, (room.get(l.method) ?? 0) - l.total);
  }
  const asked = new Map<string, number>();
  for (const t of input.tenders) asked.set(t.method, (asked.get(t.method) ?? 0) + t.amountPaise);
  for (const [method, amount] of asked) {
    if (amount > (room.get(method) ?? 0)) {
      throw new AppError(
        409,
        ErrorCode.PosRefundMethod,
        `This sale was not paid enough by ${method} to refund ${amount} that way: refund it by the method it was paid with, or ask a manager`,
      );
    }
  }
  const cash = asked.get('cash') ?? 0;
  if (cash > 0) await assertDrawerHas(tx, input.session, cash);
}

// ───────────────────────── void ─────────────────────────

export async function voidPosSale(
  database: typeof Db,
  input: { storeId: string; saleId: string; actorId: string; reason: string; canOverride: boolean },
): Promise<{ saleId: string; creditNoteId: string | null }> {
  return await database.transaction(async (tx) => {
    await lockSale(tx, input.saleId);
    const sale = await tx.query.posSales.findFirst({
      where: eq(posSales.id, input.saleId),
      with: { items: true },
    });
    if (!sale || sale.storeId !== input.storeId) {
      throw new AppError(404, ErrorCode.NotFound, 'Sale not found');
    }
    if (sale.status !== 'completed') {
      throw new AppError(409, ErrorCode.InvalidState, `Cannot void a ${sale.status} sale`);
    }
    // A void undoes the sale inside the drawer it was rung in. Once that day is closed (or over) the cash has been
    // counted and handed on, so the sale is taken back by a return, which is dated and counted today.
    // Voiding a cash sale takes its cash back out, which a paid-out since may have left the drawer without. As for a
    // cash refund, only a manager may let the drawer go short.
    const [{ cash }] = (await tx
      .select({ cash: sql<number>`coalesce(sum(${posPayments.amountPaise}), 0)::bigint` })
      .from(posPayments)
      .where(and(eq(posPayments.saleId, sale.id), eq(posPayments.method, 'cash'), eq(posPayments.direction, 'collect')))) as [{ cash: number }];
    const session = await takeOpenDay(tx, {
      storeId: input.storeId,
      accountId: input.actorId,
      now: new Date(),
      lock: Number(cash) > 0 ? 'update' : 'share',
    });
    if (sale.daySessionId !== session.id) {
      throw new AppError(
        409,
        ErrorCode.PosVoidWindow,
        'This sale was rung on an earlier day and can no longer be voided: take it back with a return',
      );
    }
    // A return / exchange document is already a reversal: voiding it would flip its status
    // without undoing the refund or the restock, re-opening the returnable qty for a second refund.
    if (sale.originalSaleId) {
      throw new AppError(409, ErrorCode.InvalidState, 'A return or exchange cannot be voided');
    }
    // Void is a FULL reversal (restocks every line, credit-notes the whole invoice); doing that
    // after part of the sale was already returned / exchanged would reverse those units twice.
    const alreadyReturned = await loadReturnedByItem(tx, sale.items.map((i) => i.id));
    if ([...alreadyReturned.values()].some((r) => r.qty > 0)) {
      throw new AppError(
        409,
        ErrorCode.InvalidState,
        'This sale already has returns or exchanges and can no longer be voided',
      );
    }

    if (Number(cash) > 0 && !input.canOverride) await assertDrawerHas(tx, session, Number(cash));

    const { credit } = await reverseOriginal(tx, {
      original: sale,
      lines: sale.items.map((i) => ({ originalSaleItemId: i.id, qty: i.qty })),
      actorId: input.actorId,
      restockReason: 'pos_void_restock',
      refId: sale.id,
      creditReason: `Void: ${input.reason}`,
    });
    await casStatus(tx, posSales, sale.id, 'completed', {
      status: 'voided',
      voidedAt: new Date(),
      voidReason: input.reason,
      voidedByAccountId: input.actorId,
      updatedAt: new Date(),
    });
    // The bill never stood: its invoice is fully credited the day it was issued, so it leaves the GST return and so
    // does the credit note against it (the two cancel out of the return instead of one being counted alone).
    await tx.update(invoices).set({ status: 'credited' }).where(eq(invoices.id, sale.invoiceId!));
    await recordAudit(
      {
        actor: { kind: 'retailer', sub: input.actorId },
        action: 'pos.sale.void',
        resourceKind: 'pos_sale',
        resourceId: sale.id,
        after: { payablePaise: sale.payablePaise, creditNoteId: credit.creditNoteId },
        note: input.reason,
      },
      { tx },
    );
    return { saleId: sale.id, creditNoteId: credit.creditNoteId };
  });
}

// ───────────────────────── return / exchange ─────────────────────────

export type PosReturnInput = {
  storeId: string;
  cashierAccountId: string;
  idempotencyKey: string;
  originalSaleId: string;
  reason: string;
  lines: ReturnLineRequest[];
  refundTenders: PosTenderInput[];
  /** A manager may refund by another method and out of an empty drawer. */
  canOverride: boolean;
};

/** A key replays the one request it was first used for: that return of that sale in that store. */
function assertReplayOf(
  existing: typeof posSales.$inferSelect,
  input: { originalSaleId: string },
  hash: string,
): void {
  assertSameRequest(existing, hash);
  if (existing.originalSaleId !== input.originalSaleId) {
    throw new AppError(409, ErrorCode.IdempotencyConflict, 'This idempotency key was already used for a different request');
  }
}

const hasCash = (tenders: PosTenderInput[] | undefined) => (tenders ?? []).some((t) => t.method === 'cash');

/** The credit-note figures of a reversal, as the (negative) ledger columns of the return row. */
const reversedLedger = (credit: { taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number; roundOffPaise: number }) => ({
  taxable: credit.taxablePaise,
  cgst: credit.cgstPaise,
  sgst: credit.sgstPaise,
  igst: credit.igstPaise,
  tax: credit.cgstPaise + credit.sgstPaise + credit.igstPaise,
  roundOff: credit.roundOffPaise,
});

async function insertReturnLines(tx: Tx, returnSaleId: string, plans: ReturnLinePlan[]): Promise<void> {
  for (const p of plans) {
    await tx.insert(posReturnLines).values({
      id: newId(IdPrefix.PosReturnLine),
      returnSaleId,
      originalSaleItemId: p.item.id,
      variantId: p.item.variantId,
      qty: p.qty,
      refundPaise: p.refundPaise,
      restock: p.restock,
    });
  }
}

export async function createPosReturn(
  database: typeof Db,
  input: PosReturnInput,
): Promise<{ returnSaleId: string; refundPaise: number; creditNoteId: string | null }> {
  const hash = requestHash({
    kind: 'return',
    originalSaleId: input.originalSaleId,
    reason: input.reason,
    lines: input.lines,
    refundTenders: input.refundTenders,
  });
  return await database.transaction(async (tx) => {
    const prior = await claimKey(tx, input.storeId, input.idempotencyKey);
    if (prior) {
      assertReplayOf(prior, input, hash);
      // A return row stores its refund as a negative payable.
      return { returnSaleId: prior.id, refundPaise: -prior.payablePaise, creditNoteId: null };
    }
    // Row lock on the original sale: concurrent returns of the same sale run one at a time.
    await lockSale(tx, input.originalSaleId);
    const session = await takeOpenDay(tx, {
      storeId: input.storeId,
      accountId: input.cashierAccountId,
      now: new Date(),
      lock: hasCash(input.refundTenders) ? 'update' : 'share',
    });

    const original = await tx.query.posSales.findFirst({
      where: eq(posSales.id, input.originalSaleId),
      with: { items: true },
    });
    if (!original || original.storeId !== input.storeId) {
      throw new AppError(404, ErrorCode.NotFound, 'Original sale not found');
    }
    if (original.status !== 'completed') {
      throw new AppError(409, ErrorCode.InvalidState, 'Can only return against a completed sale');
    }

    const returnSaleId = newId(IdPrefix.PosSale);
    const { plans, refundPaise, credit } = await reverseOriginal(tx, {
      original,
      lines: input.lines,
      actorId: input.cashierAccountId,
      restockReason: 'pos_return_restock',
      refId: returnSaleId,
      creditReason: `Return: ${input.reason}`,
    });

    const refundApplied = input.refundTenders.reduce((s, t) => s + t.amountPaise, 0);
    if (refundApplied !== refundPaise) {
      throw new AppError(
        400,
        ErrorCode.ValidationError,
        `Refund tenders (${refundApplied}) must equal the refund due (${refundPaise})`,
      );
    }
    await assertRefundAllowed(tx, {
      session,
      originalSaleId: original.id,
      tenders: input.refundTenders,
      canOverride: input.canOverride,
    });

    const r = reversedLedger(credit);
    await tx.insert(posSales).values({
      id: returnSaleId,
      storeId: input.storeId,
      cashierAccountId: input.cashierAccountId,
      status: 'completed',
      daySessionId: session.id,
      note: `Return: ${input.reason}`,
      customerId: original.customerId,
      customerNameSnap: original.customerNameSnap,
      customerPhoneSnap: original.customerPhoneSnap,
      customerGstinSnap: original.customerGstinSnap,
      customerAddressSnap: original.customerAddressSnap,
      storeLegalNameSnap: original.storeLegalNameSnap,
      storeGstinSnap: original.storeGstinSnap,
      storeStateCodeSnap: original.storeStateCodeSnap,
      storeAddressSnap: original.storeAddressSnap,
      taxSplitKind: original.taxSplitKind,
      pricingMode: original.pricingMode,
      // Stored as negative ledger values — this row reduces the day's takings.
      itemsGrossPaise: -refundPaise,
      taxableValuePaise: -r.taxable,
      cgstPaise: -r.cgst,
      sgstPaise: -r.sgst,
      igstPaise: -r.igst,
      taxPaise: -r.tax,
      roundOffPaise: -r.roundOff,
      payablePaise: -refundPaise,
      originalSaleId: original.id,
      idempotencyKey: input.idempotencyKey,
      requestHash: hash,
      completedAt: new Date(),
    });
    await insertReturnLines(tx, returnSaleId, plans);
    await insertTenders(tx, returnSaleId, 'refund', input.refundTenders);
    await recordAudit(
      {
        actor: { kind: 'retailer', sub: input.cashierAccountId },
        action: 'pos.sale.return',
        resourceKind: 'pos_sale',
        resourceId: returnSaleId,
        after: {
          originalSaleId: original.id,
          refundPaise,
          refundTenders: input.refundTenders.map((t) => ({ method: t.method, amountPaise: t.amountPaise })),
          creditNoteId: credit.creditNoteId,
          managerOverride: input.canOverride,
        },
        note: input.reason,
      },
      { tx },
    );
    return { returnSaleId, refundPaise, creditNoteId: credit.creditNoteId };
  });
}

type PosExchangeResult = {
  exchangeSaleId: string;
  newInvoiceId: string;
  newInvoiceNumber: string;
  returnRefundPaise: number;
  newPayablePaise: number;
  netPaise: number;
  creditNoteId: string | null;
};

/** Rebuild an exchange's result from its stored rows for an idempotent replay. */
async function exchangeReplay(
  tx: Tx,
  existing: typeof posSales.$inferSelect,
  input: { originalSaleId: string },
  hash: string,
): Promise<PosExchangeResult> {
  assertReplayOf(existing, input, hash);
  const returned = await tx
    .select({ refundPaise: posReturnLines.refundPaise })
    .from(posReturnLines)
    .where(eq(posReturnLines.returnSaleId, existing.id));
  const returnRefundPaise = returned.reduce((s, l) => s + l.refundPaise, 0);
  const invoice = existing.invoiceId
    ? await tx.query.invoices.findFirst({
        where: eq(invoices.id, existing.invoiceId),
        columns: { invoiceNumber: true },
      })
    : undefined;
  return {
    exchangeSaleId: existing.id,
    newInvoiceId: existing.invoiceId ?? '',
    newInvoiceNumber: invoice?.invoiceNumber ?? '',
    returnRefundPaise,
    newPayablePaise: existing.payablePaise + returnRefundPaise,
    netPaise: existing.payablePaise,
    creditNoteId: null,
  };
}

export type PosExchangeInput = {
  storeId: string;
  cashierAccountId: string;
  idempotencyKey: string;
  originalSaleId: string;
  reason: string;
  /** Lines from the original sale being handed back. */
  returnLines: ReturnLineRequest[];
  /** Replacement variants being sold. */
  newLines: PosLineInput[];
  /** Used when the new items cost MORE than the returned ones (net > 0). */
  collectTenders?: PosTenderInput[] | undefined;
  /** Used when the returned items are worth MORE (net < 0) — refund the difference. */
  refundTenders?: PosTenderInput[] | undefined;
  pricingMode?: PosPricingMode | undefined;
  canOverride: boolean;
};

/**
 * In-store EXCHANGE (size swap etc.): hand back some original line(s) AND sell replacement
 * variant(s), settling only the NET difference. Modelled as ONE net `posSales` row
 * (`originalSaleId` set) with the new items as `posSaleItems`, the returned items as
 * `posReturnLines`, one net payment leg, a NEW tax invoice for the new items, and a credit
 * note against the original invoice for the returned items. The row takes the original's
 * tax split (same customer), so the net GST guard always holds.
 */
export async function createPosExchange(
  database: typeof Db,
  input: PosExchangeInput,
): Promise<PosExchangeResult> {
  const newLines = mergeLines(input.newLines);
  const store = await loadActiveStore(database, input.storeId);
  const hash = requestHash({
    kind: 'exchange',
    originalSaleId: input.originalSaleId,
    reason: input.reason,
    returnLines: input.returnLines,
    newLines: [...newLines].sort((a, b) => (a.variantId < b.variantId ? -1 : 1)),
    collectTenders: input.collectTenders,
    refundTenders: input.refundTenders,
    pricingMode: input.pricingMode,
  });

  return await database.transaction(async (tx) => {
    const prior = await claimKey(tx, store.id, input.idempotencyKey);
    if (prior) return await exchangeReplay(tx, prior, input, hash);
    await lockSale(tx, input.originalSaleId);
    const session = await takeOpenDay(tx, {
      storeId: store.id,
      accountId: input.cashierAccountId,
      now: new Date(),
      lock: hasCash(input.refundTenders) ? 'update' : 'share',
    });

    const original = await tx.query.posSales.findFirst({
      where: eq(posSales.id, input.originalSaleId),
      with: { items: true },
    });
    if (!original || original.storeId !== store.id) {
      throw new AppError(404, ErrorCode.NotFound, 'Original sale not found');
    }
    if (original.status !== 'completed') {
      throw new AppError(409, ErrorCode.InvalidState, 'Can only exchange against a completed sale');
    }

    // The new side is priced like any sale, and shares the original's tax treatment (same customer).
    const { pricing } = await resolvePricingVariants(tx, store.id, newLines);
    const newPriced = pricePosSale({
      variants: pricing,
      lines: newLines,
      gstScheme: store.gstScheme,
      taxSplitKind: original.taxSplitKind,
      ...(input.pricingMode !== undefined && { pricingMode: input.pricingMode }),
    });
    const exchangeSaleId = newId(IdPrefix.PosSale);

    // ── Return side: restock, and a credit note against the original invoice ──
    const { plans, refundPaise: R, credit } = await reverseOriginal(tx, {
      original,
      lines: input.returnLines,
      actorId: input.cashierAccountId,
      restockReason: 'pos_return_restock',
      refId: exchangeSaleId,
      creditReason: `Exchange return: ${input.reason}`,
    });

    // ── New side: decrement stock atomically (never oversell) ──
    await setStockContext(tx, {
      reason: 'pos_sale',
      actorKind: 'retailer',
      actorId: input.cashierAccountId,
      refKind: 'pos_sale',
      refId: exchangeSaleId,
    });
    for (const l of newLines) {
      const [updated] = await tx
        .update(variants)
        .set({ stock: sql`${variants.stock} - ${l.qty}` })
        .where(
          and(eq(variants.id, l.variantId), sql`${variants.stock} - ${variants.reserved} >= ${l.qty}`),
        )
        .returning({ stock: variants.stock });
      if (!updated) {
        throw new AppError(409, ErrorCode.OrderStockUnavailable, `Insufficient stock for one or more items`);
      }
    }

    // ── Net settlement ──
    const N = newPriced.payablePaise;
    const net = N - R;
    const collect = input.collectTenders ?? [];
    const refund = input.refundTenders ?? [];
    let tenderedPaise = 0;
    let changePaise = 0;
    if (net > 0) {
      if (refund.length > 0) throw AppError.validation('No refund tenders when the customer owes a difference');
      ({ tenderedPaise, changePaise } = validateTenders(collect, net));
    } else if (net < 0) {
      if (collect.length > 0) throw AppError.validation('No collect tenders when refunding a difference');
      const applied = refund.reduce((s, t) => s + t.amountPaise, 0);
      if (applied !== -net) {
        throw new AppError(400, ErrorCode.ValidationError, `Refund (${applied}) must equal the refund due (${-net})`);
      }
      await assertRefundAllowed(tx, {
        session,
        originalSaleId: original.id,
        tenders: refund,
        canOverride: input.canOverride,
      });
    } else if (collect.length > 0 || refund.length > 0) {
      throw AppError.validation('An even exchange takes no tenders');
    }

    const r = reversedLedger(credit);
    await tx.insert(posSales).values({
      id: exchangeSaleId,
      storeId: store.id,
      cashierAccountId: input.cashierAccountId,
      status: 'completed',
      daySessionId: session.id,
      note: `Exchange: ${input.reason}`,
      customerId: original.customerId,
      customerNameSnap: original.customerNameSnap,
      customerPhoneSnap: original.customerPhoneSnap,
      customerGstinSnap: original.customerGstinSnap,
      customerAddressSnap: original.customerAddressSnap,
      storeLegalNameSnap: store.legalName,
      storeGstinSnap: sellerIdentity(store).gstin,
      storeStateCodeSnap: sellerStateCode(store),
      storeAddressSnap: sellerIdentity(store).address,
      taxSplitKind: original.taxSplitKind,
      pricingMode: input.pricingMode ?? 'tax_inclusive',
      // Net ledger — returned value nets down the new sale so the day reconciles on one row.
      itemsGrossPaise: newPriced.itemsGrossPaise - R,
      lineDiscountPaise: newPriced.lineDiscountPaise,
      billDiscountPaise: 0,
      taxableValuePaise: newPriced.taxableValuePaise - r.taxable,
      cgstPaise: newPriced.cgstPaise - r.cgst,
      sgstPaise: newPriced.sgstPaise - r.sgst,
      igstPaise: newPriced.igstPaise - r.igst,
      taxPaise: newPriced.taxPaise - r.tax,
      roundOffPaise: newPriced.roundOffPaise - r.roundOff,
      payablePaise: net,
      tenderedPaise,
      changePaise,
      originalSaleId: original.id,
      idempotencyKey: input.idempotencyKey,
      requestHash: hash,
      completedAt: new Date(),
    });

    const newSaleItemIds = await insertSaleItems(tx, exchangeSaleId, newPriced);
    await insertReturnLines(tx, exchangeSaleId, plans);
    await insertTenders(tx, exchangeSaleId, 'collect', collect);
    await insertTenders(tx, exchangeSaleId, 'refund', refund);

    // New tax invoice for the new items.
    const { invoiceId, invoiceNumber } = await insertPosInvoice(tx, {
      saleId: exchangeSaleId,
      store,
      customer: {
        name: original.customerNameSnap,
        phone: original.customerPhoneSnap,
        gstin: original.customerGstinSnap,
        address: original.customerAddressSnap,
      },
      lines: newPriced.lines,
      saleItemIds: newSaleItemIds,
      taxSplitKind: original.taxSplitKind,
      cgstPaise: newPriced.cgstPaise,
      roundOffPaise: newPriced.roundOffPaise,
    });
    await tx.update(posSales).set({ invoiceId }).where(eq(posSales.id, exchangeSaleId));
    await recordAudit(
      {
        actor: { kind: 'retailer', sub: input.cashierAccountId },
        action: 'pos.sale.exchange',
        resourceKind: 'pos_sale',
        resourceId: exchangeSaleId,
        after: { originalSaleId: original.id, returnRefundPaise: R, newPayablePaise: N, netPaise: net, managerOverride: input.canOverride },
        note: input.reason,
      },
      { tx },
    );

    return {
      exchangeSaleId,
      newInvoiceId: invoiceId,
      newInvoiceNumber: invoiceNumber,
      returnRefundPaise: R,
      newPayablePaise: N,
      netPaise: net,
      creditNoteId: credit.creditNoteId,
    };
  });
}

// ───────────────────────── internal writers ─────────────────────────

async function insertSaleItems(tx: Tx, saleId: string, priced: PosPricing): Promise<string[]> {
  const ids: string[] = [];
  // What the customer paid is shared over the lines by what each costs, so the rupee round-off lands on a line and a
  // return of every line refunds the payable to the paisa.
  const payableShares = allocateProportional(
    priced.payablePaise,
    priced.lines.map((l) => l.netLinePaise),
  );
  for (const [i, l] of priced.lines.entries()) {
    const id = newId(IdPrefix.PosSaleItem);
    ids.push(id);
    await tx.insert(posSaleItems).values({
      id,
      saleId,
      listingId: l.listingId,
      variantId: l.variantId,
      listingNameSnap: l.listingNameSnap,
      brandSnap: l.brandSnap,
      categorySnap: l.categorySnap,
      attributesLabelSnap: l.attributesLabelSnap,
      hsnSnap: l.hsnSnap,
      skuSnap: l.skuSnap,
      barcodeSnap: l.barcodeSnap,
      qty: l.qty,
      unitMrpPaise: l.unitMrpPaise,
      lineGrossPaise: l.lineGrossPaise,
      lineDiscountPaise: l.lineDiscountPaise + l.billDiscountAllocPaise,
      gstRateBp: l.gstRateBp,
      taxableValuePaise: l.taxableValuePaise,
      gstPaise: l.gstPaise,
      netLinePaise: l.netLinePaise,
      linePayablePaise: payableShares[i]!,
    });
  }
  await snapshotSaleCosts(tx, { posSaleId: saleId });
  return ids;
}
