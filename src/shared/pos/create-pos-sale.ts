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
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { casStatus } from '@/shared/db/cas.js';
import type { DbOrTx, Tx } from '@/shared/db/executor.js';
import {
  inventoryAdjustments,
  invoices,
  posPayments,
  posReturnLines,
  posSaleItems,
  posSales,
  retailerAccounts,
  retailerStores,
  variants,
} from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { counterCreditPicks, fullCreditPicks, insertCreditNote } from '@/shared/invoicing/credit-note.js';
import {
  posTaxSplitFor,
  pricePosSale,
  type PosPricing,
  type PosPricingMode,
  type PricingVariant,
} from './pricing.js';
import { insertPosInvoice } from './pos-invoice.js';
import { resolveCustomer, type PosCustomerInput } from './customers.js';
import { takeOpenDay } from './day-session.js';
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
      taxSplitKind: posTaxSplitFor(store.stateCode, customer.snap.gstin),
      ...(input.billDiscountPaise !== undefined && { billDiscountPaise: input.billDiscountPaise }),
      ...(input.pricingMode !== undefined && { pricingMode: input.pricingMode }),
    });
    if (priced.payablePaise <= 0) throw AppError.validation('There is nothing to pay on this bill');
    const { tenderedPaise, changePaise } = validateTenders(input.tenders, priced.payablePaise);

    // Reuse the parked bill row id when finalising a held bill; else mint a new sale id.
    const saleId = input.holdSaleId ?? newId(IdPrefix.PosSale);

    // Decrement shared stock atomically — never oversell against online reservations.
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
      await tx.insert(inventoryAdjustments).values({
        id: newId(IdPrefix.InventoryAdjustment),
        variantId: l.variantId,
        delta: -l.qty,
        newStock: updated.stock,
        reason: 'pos_sale',
        actorKind: 'retailer',
        actorId: input.cashierAccountId,
        refKind: 'pos_sale',
        refId: saleId,
      });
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
      storeGstinSnap: store.gstin,
      storeStateCodeSnap: store.stateCode,
      storeAddressSnap: store.address,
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
      taxSplitKind: posTaxSplitFor(store.stateCode, customer.snap.gstin),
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
      storeGstinSnap: store.gstin,
      storeStateCodeSnap: store.stateCode,
      storeAddressSnap: store.address,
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

/**
 * Qty already handed back per ORIGINAL sale line, summed over every completed (non-voided)
 * return / exchange document that references it (`pos_return_lines.original_sale_item_id`).
 */
export async function loadReturnedQtyByItem(
  database: Pick<typeof Db, 'select'>,
  itemIds: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (itemIds.length === 0) return out;
  const rows = await database
    .select({
      itemId: posReturnLines.originalSaleItemId,
      qty: sql<number>`coalesce(sum(${posReturnLines.qty}), 0)::int`,
    })
    .from(posReturnLines)
    .innerJoin(posSales, eq(posSales.id, posReturnLines.returnSaleId))
    .where(and(inArray(posReturnLines.originalSaleItemId, itemIds), eq(posSales.status, 'completed')))
    .groupBy(posReturnLines.originalSaleItemId);
  for (const r of rows) out.set(r.itemId, Number(r.qty));
  return out;
}

/**
 * Serialise returns/exchanges/voids on one sale: take its row lock so two concurrent
 * returns cannot both read "nothing returned yet" and each refund the same unit.
 */
async function lockSale(tx: Tx, saleId: string): Promise<void> {
  await tx.select({ id: posSales.id }).from(posSales).where(eq(posSales.id, saleId)).for('update');
}

/**
 * Validate requested return lines against what was SOLD and what has ALREADY come back.
 * Call inside the transaction, after {@link lockSale}.
 *  - line not on the sale -> 404; non-positive qty, or a single request asking for more than
 *    was sold (duplicate lines are summed) -> 422;
 *  - requested + already returned > sold -> 409 `pos_return_qty_exceeded` (the double-refund guard).
 */
function assertReturnWithinSold(
  lines: { originalSaleItemId: string; qty: number }[],
  itemById: Map<string, SaleItemRow>,
  returnedByItem: Map<string, number>,
): void {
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
    const already = returnedByItem.get(itemId) ?? 0;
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
}

// ───────────────────────── void ─────────────────────────

export async function voidPosSale(
  database: typeof Db,
  input: { storeId: string; saleId: string; actorId: string; reason: string },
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
    const session = await takeOpenDay(tx, { storeId: input.storeId, accountId: input.actorId, now: new Date() });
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
    const alreadyReturned = await loadReturnedQtyByItem(
      tx,
      sale.items.map((i) => i.id),
    );
    if ([...alreadyReturned.values()].some((q) => q > 0)) {
      throw new AppError(
        409,
        ErrorCode.InvalidState,
        'This sale already has returns or exchanges and can no longer be voided',
      );
    }

    // Restore stock.
    for (const it of sale.items) {
      const [updated] = await tx
        .update(variants)
        .set({ stock: sql`${variants.stock} + ${it.qty}` })
        .where(eq(variants.id, it.variantId))
        .returning({ stock: variants.stock });
      await tx.insert(inventoryAdjustments).values({
        id: newId(IdPrefix.InventoryAdjustment),
        variantId: it.variantId,
        delta: it.qty,
        newStock: updated?.stock ?? 0,
        reason: 'pos_void_restock',
        actorKind: 'retailer',
        actorId: input.actorId,
        refKind: 'pos_sale',
        refId: sale.id,
      });
    }

    await tx
      .update(posSales)
      .set({
        status: 'voided',
        voidedAt: new Date(),
        voidReason: input.reason,
        voidedByAccountId: input.actorId,
        updatedAt: new Date(),
      })
      .where(eq(posSales.id, sale.id));

    // Credit note against the POS invoice (full reversal).
    let creditNoteId: string | null = null;
    if (sale.invoiceId) {
      creditNoteId = (
        await insertCreditNote(tx, {
          parentInvoiceId: sale.invoiceId,
          reason: `Void: ${input.reason}`,
          issuedAt: new Date(),
          picks: await fullCreditPicks(tx, sale.invoiceId),
        })
      ).creditNoteId;
    }
    return { saleId: sale.id, creditNoteId };
  });
}

// ───────────────────────── return / exchange ─────────────────────────

export type PosReturnInput = {
  storeId: string;
  cashierAccountId: string;
  idempotencyKey: string;
  originalSaleId: string;
  reason: string;
  lines: { originalSaleItemId: string; qty: number; restock?: boolean | undefined }[];
  refundTenders: PosTenderInput[];
};

export async function createPosReturn(
  database: typeof Db,
  input: PosReturnInput,
): Promise<{ returnSaleId: string; refundPaise: number; creditNoteId: string | null }> {
  const replayOf = (existing: typeof posSales.$inferSelect) => {
    // An idempotency key is bound to ONE return of ONE sale in ONE store.
    if (existing.storeId !== input.storeId || existing.originalSaleId !== input.originalSaleId) {
      throw new AppError(
        409,
        ErrorCode.IdempotencyConflict,
        'This idempotency key was already used for a different request',
      );
    }
    // A return row stores its refund as a negative payable.
    return { returnSaleId: existing.id, refundPaise: -existing.payablePaise, creditNoteId: null };
  };
  // Replays answer with the original result BEFORE any over-return check runs.
  const existing = await database.query.posSales.findFirst({
    where: eq(posSales.idempotencyKey, input.idempotencyKey),
  });
  if (existing) return replayOf(existing);

  return await database.transaction(async (tx) => {
    // Row lock on the original sale: concurrent returns of the same sale run one at a time.
    await lockSale(tx, input.originalSaleId);
    // ...so a same-key request that lost the race sees the winner here and replays it.
    const raced = await tx.query.posSales.findFirst({
      where: eq(posSales.idempotencyKey, input.idempotencyKey),
    });
    if (raced) return replayOf(raced);
    const session = await takeOpenDay(tx, { storeId: input.storeId, accountId: input.cashierAccountId, now: new Date() });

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

    const itemById = new Map(original.items.map((i) => [i.id, i]));
    assertReturnWithinSold(
      input.lines,
      itemById,
      await loadReturnedQtyByItem(
        tx,
        original.items.map((i) => i.id),
      ),
    );
    let refundPaise = 0;
    let taxableReversed = 0;
    let taxReversed = 0;
    const returnSaleId = newId(IdPrefix.PosSale);

    for (const rl of input.lines) {
      const orig = itemById.get(rl.originalSaleItemId);
      if (!orig) throw new AppError(404, ErrorCode.NotFound, 'Return line not on original sale');
      if (rl.qty <= 0 || rl.qty > orig.qty) {
        throw AppError.validation('Return qty exceeds purchased qty');
      }
      // Pro-rata refund off the original line's net (incl. tax) and tax components.
      const lineRefund = Math.round((orig.netLinePaise * rl.qty) / orig.qty);
      const lineTaxable = Math.round((orig.taxableValuePaise * rl.qty) / orig.qty);
      const lineTax = lineRefund - lineTaxable;
      refundPaise += lineRefund;
      taxableReversed += lineTaxable;
      taxReversed += lineTax;

      if (rl.restock !== false) {
        const [updated] = await tx
          .update(variants)
          .set({ stock: sql`${variants.stock} + ${rl.qty}` })
          .where(eq(variants.id, orig.variantId))
          .returning({ stock: variants.stock });
        await tx.insert(inventoryAdjustments).values({
          id: newId(IdPrefix.InventoryAdjustment),
          variantId: orig.variantId,
          delta: rl.qty,
          newStock: updated?.stock ?? 0,
          reason: 'pos_return_restock',
          actorKind: 'retailer',
          actorId: input.cashierAccountId,
          refKind: 'pos_sale',
          refId: returnSaleId,
        });
      }
    }

    const refundApplied = input.refundTenders.reduce((s, t) => s + t.amountPaise, 0);
    if (refundApplied !== refundPaise) {
      throw new AppError(
        400,
        ErrorCode.ValidationError,
        `Refund tenders (${refundApplied}) must equal the refund due (${refundPaise})`,
      );
    }

    const cgst = Math.floor(taxReversed / 2);
    const sgst = taxReversed - cgst;
    await tx.insert(posSales).values({
      id: returnSaleId,
      storeId: input.storeId,
      cashierAccountId: input.cashierAccountId,
      status: 'completed',
      daySessionId: session.id,
      note: `Return: ${input.reason}`,
      customerNameSnap: original.customerNameSnap,
      customerPhoneSnap: original.customerPhoneSnap,
      customerGstinSnap: original.customerGstinSnap,
      customerAddressSnap: original.customerAddressSnap,
      storeLegalNameSnap: original.storeLegalNameSnap,
      storeGstinSnap: original.storeGstinSnap,
      storeStateCodeSnap: original.storeStateCodeSnap,
      storeAddressSnap: original.storeAddressSnap,
      pricingMode: original.pricingMode,
      // Stored as negative ledger values — this row reduces the day's takings.
      itemsGrossPaise: -refundPaise,
      taxableValuePaise: -taxableReversed,
      cgstPaise: -cgst,
      sgstPaise: -sgst,
      taxPaise: -taxReversed,
      payablePaise: -refundPaise,
      originalSaleId: original.id,
      idempotencyKey: input.idempotencyKey,
      completedAt: new Date(),
    });

    for (const rl of input.lines) {
      const orig = itemById.get(rl.originalSaleItemId)!;
      const lineRefund = Math.round((orig.netLinePaise * rl.qty) / orig.qty);
      await tx.insert(posReturnLines).values({
        id: newId(IdPrefix.PosReturnLine),
        returnSaleId,
        originalSaleItemId: rl.originalSaleItemId,
        variantId: orig.variantId,
        qty: rl.qty,
        refundPaise: lineRefund,
        restock: rl.restock !== false,
      });
    }

    for (const t of input.refundTenders) {
      await tx.insert(posPayments).values({
        id: newId(IdPrefix.PosPayment),
        saleId: returnSaleId,
        method: t.method,
        direction: 'refund',
        amountPaise: t.amountPaise,
        reference: t.reference ?? null,
      });
    }

    let creditNoteId: string | null = null;
    if (original.invoiceId) {
      creditNoteId = (
        await insertCreditNote(tx, {
          parentInvoiceId: original.invoiceId,
          reason: `Return: ${input.reason}`,
          issuedAt: new Date(),
          picks: await counterCreditPicks(
            tx,
            original.invoiceId,
            input.lines.map((l) => ({ saleItemId: l.originalSaleItemId, qty: l.qty })),
          ),
        })
      ).creditNoteId;
    }
    return { returnSaleId, refundPaise, creditNoteId };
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

/**
 * Rebuild an exchange's result from its stored rows for an idempotent replay. A key is bound to
 * ONE exchange of ONE sale in ONE store; reuse for anything else is a conflict, not a replay.
 */
async function exchangeReplay(
  q: Pick<typeof Db, 'select' | 'query'>,
  existing: typeof posSales.$inferSelect,
  input: { storeId: string; originalSaleId: string },
): Promise<PosExchangeResult> {
  if (existing.storeId !== input.storeId || existing.originalSaleId !== input.originalSaleId) {
    throw new AppError(
      409,
      ErrorCode.IdempotencyConflict,
      'This idempotency key was already used for a different request',
    );
  }
  const returned = await q
    .select({ refundPaise: posReturnLines.refundPaise })
    .from(posReturnLines)
    .where(eq(posReturnLines.returnSaleId, existing.id));
  const returnRefundPaise = returned.reduce((s, l) => s + l.refundPaise, 0);
  const invoice = existing.invoiceId
    ? await q.query.invoices.findFirst({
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
  returnLines: { originalSaleItemId: string; qty: number; restock?: boolean | undefined }[];
  /** Replacement variants being sold. */
  newLines: PosLineInput[];
  /** Used when the new items cost MORE than the returned ones (net > 0). */
  collectTenders?: PosTenderInput[] | undefined;
  /** Used when the returned items are worth MORE (net < 0) — refund the difference. */
  refundTenders?: PosTenderInput[] | undefined;
  pricingMode?: PosPricingMode | undefined;
};

/**
 * In-store EXCHANGE (size swap etc.): hand back some original line(s) AND sell replacement
 * variant(s), settling only the NET difference. Modelled as ONE net `posSales` row
 * (`originalSaleId` set) with the new items as `posSaleItems`, the returned items as
 * `posReturnLines`, one net payment leg, a NEW tax invoice for the new items, and a credit
 * note against the original invoice for the returned items. New + returned sides share the
 * original's `taxSplitKind` (same customer) so the net GST split guard always holds.
 */
export async function createPosExchange(
  database: typeof Db,
  input: PosExchangeInput,
): Promise<{
  exchangeSaleId: string;
  newInvoiceId: string;
  newInvoiceNumber: string;
  returnRefundPaise: number;
  newPayablePaise: number;
  netPaise: number;
  creditNoteId: string | null;
}> {
  // Replays answer with the original result BEFORE any over-return check runs.
  const existing = await database.query.posSales.findFirst({
    where: eq(posSales.idempotencyKey, input.idempotencyKey),
  });
  if (existing) return await exchangeReplay(database, existing, input);

  const store = await loadActiveStore(database, input.storeId);
  const newLines = mergeLines(input.newLines);

  const original = await database.query.posSales.findFirst({
    where: eq(posSales.id, input.originalSaleId),
    with: { items: true },
  });
  if (!original || original.storeId !== store.id) {
    throw new AppError(404, ErrorCode.NotFound, 'Original sale not found');
  }
  if (original.status !== 'completed') {
    throw new AppError(409, ErrorCode.InvalidState, 'Can only exchange against a completed sale');
  }

  // New side inherits the original's tax treatment (same customer) so the net split stays valid.
  const taxSplitKind = posTaxSplitFor(store.stateCode, original.customerGstinSnap ?? undefined);
  const { pricing } = await resolvePricingVariants(database, store.id, newLines);
  const newPriced = pricePosSale({
    variants: pricing,
    lines: newLines,
    gstScheme: store.gstScheme,
    taxSplitKind,
    ...(input.pricingMode !== undefined && { pricingMode: input.pricingMode }),
  });

  const exchangeSaleId = newId(IdPrefix.PosSale);

  const result = await database.transaction(async (tx) => {
    // Row lock on the original sale: concurrent returns/exchanges of it run one at a time.
    await lockSale(tx, input.originalSaleId);
    // ...so a same-key request that lost the race replays the winner instead of failing.
    const raced = await tx.query.posSales.findFirst({
      where: eq(posSales.idempotencyKey, input.idempotencyKey),
    });
    if (raced) return { replay: await exchangeReplay(tx, raced, input) };
    // The pre-transaction read had no lock; re-check the sale is still completed.
    const locked = await tx.query.posSales.findFirst({
      where: eq(posSales.id, input.originalSaleId),
      columns: { status: true },
    });
    if (locked?.status !== 'completed') {
      throw new AppError(409, ErrorCode.InvalidState, 'Can only exchange against a completed sale');
    }
    const session = await takeOpenDay(tx, { storeId: store.id, accountId: input.cashierAccountId, now: new Date() });

    const itemById = new Map(original.items.map((i) => [i.id, i]));
    assertReturnWithinSold(
      input.returnLines,
      itemById,
      await loadReturnedQtyByItem(
        tx,
        original.items.map((i) => i.id),
      ),
    );

    // ── Return side: restock + accumulate reversed value ──
    let refundValue = 0;
    let taxableReversed = 0;
    let taxReversed = 0;
    for (const rl of input.returnLines) {
      const orig = itemById.get(rl.originalSaleItemId);
      if (!orig) throw new AppError(404, ErrorCode.NotFound, 'Return line not on original sale');
      if (rl.qty <= 0 || rl.qty > orig.qty) {
        throw AppError.validation('Return qty exceeds purchased qty');
      }
      const lineRefund = Math.round((orig.netLinePaise * rl.qty) / orig.qty);
      const lineTaxable = Math.round((orig.taxableValuePaise * rl.qty) / orig.qty);
      refundValue += lineRefund;
      taxableReversed += lineTaxable;
      taxReversed += lineRefund - lineTaxable;
      if (rl.restock !== false) {
        const [updated] = await tx
          .update(variants)
          .set({ stock: sql`${variants.stock} + ${rl.qty}` })
          .where(eq(variants.id, orig.variantId))
          .returning({ stock: variants.stock });
        await tx.insert(inventoryAdjustments).values({
          id: newId(IdPrefix.InventoryAdjustment),
          variantId: orig.variantId,
          delta: rl.qty,
          newStock: updated?.stock ?? 0,
          reason: 'pos_return_restock',
          actorKind: 'retailer',
          actorId: input.cashierAccountId,
          refKind: 'pos_sale',
          refId: exchangeSaleId,
        });
      }
    }

    // ── New side: decrement stock atomically (never oversell) ──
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
      await tx.insert(inventoryAdjustments).values({
        id: newId(IdPrefix.InventoryAdjustment),
        variantId: l.variantId,
        delta: -l.qty,
        newStock: updated.stock,
        reason: 'pos_sale',
        actorKind: 'retailer',
        actorId: input.cashierAccountId,
        refKind: 'pos_sale',
        refId: exchangeSaleId,
      });
    }

    // ── Net settlement ──
    const N = newPriced.payablePaise;
    const R = refundValue;
    const net = N - R;
    const collect = input.collectTenders ?? [];
    const refund = input.refundTenders ?? [];
    let tenderedPaise = 0;
    let changePaise = 0;
    if (net > 0) {
      if (refund.length > 0) throw AppError.validation('No refund tenders when the customer owes a difference');
      const applied = collect.reduce((s, t) => s + t.amountPaise, 0);
      if (applied !== net) {
        throw new AppError(400, ErrorCode.ValidationError, `Payments (${applied}) must equal the amount due (${net})`);
      }
      tenderedPaise = collect.reduce((s, t) => s + (t.tenderedPaise ?? t.amountPaise), 0);
      changePaise = Math.max(0, tenderedPaise - net);
    } else if (net < 0) {
      if (collect.length > 0) throw AppError.validation('No collect tenders when refunding a difference');
      const applied = refund.reduce((s, t) => s + t.amountPaise, 0);
      if (applied !== -net) {
        throw new AppError(400, ErrorCode.ValidationError, `Refund (${applied}) must equal the refund due (${-net})`);
      }
    } else if (collect.length > 0 || refund.length > 0) {
      throw AppError.validation('An even exchange takes no tenders');
    }

    // Split the reversed tax by the same kind the net row uses, so the GST guard holds.
    const retCgst = taxSplitKind === 'inter_state' ? 0 : Math.floor(taxReversed / 2);
    const retSgst = taxSplitKind === 'inter_state' ? 0 : taxReversed - retCgst;
    const retIgst = taxSplitKind === 'inter_state' ? taxReversed : 0;

    await tx.insert(posSales).values({
      id: exchangeSaleId,
      storeId: store.id,
      cashierAccountId: input.cashierAccountId,
      status: 'completed',
      daySessionId: session.id,
      note: `Exchange: ${input.reason}`,
      customerNameSnap: original.customerNameSnap,
      customerPhoneSnap: original.customerPhoneSnap,
      customerGstinSnap: original.customerGstinSnap,
      customerAddressSnap: original.customerAddressSnap,
      storeLegalNameSnap: store.legalName,
      storeGstinSnap: store.gstin,
      storeStateCodeSnap: store.stateCode,
      storeAddressSnap: store.address,
      taxSplitKind,
      pricingMode: input.pricingMode ?? 'tax_inclusive',
      // Net ledger — returned value nets down the new sale so the day reconciles on one row.
      itemsGrossPaise: newPriced.itemsGrossPaise - R,
      lineDiscountPaise: newPriced.lineDiscountPaise,
      billDiscountPaise: 0,
      taxableValuePaise: newPriced.taxableValuePaise - taxableReversed,
      cgstPaise: newPriced.cgstPaise - retCgst,
      sgstPaise: newPriced.sgstPaise - retSgst,
      igstPaise: newPriced.igstPaise - retIgst,
      taxPaise: newPriced.taxPaise - taxReversed,
      roundOffPaise: newPriced.roundOffPaise,
      payablePaise: net,
      tenderedPaise,
      changePaise,
      originalSaleId: original.id,
      idempotencyKey: input.idempotencyKey,
      completedAt: new Date(),
    });

    const newSaleItemIds = await insertSaleItems(tx, exchangeSaleId, newPriced);

    for (const rl of input.returnLines) {
      const orig = itemById.get(rl.originalSaleItemId)!;
      const lineRefund = Math.round((orig.netLinePaise * rl.qty) / orig.qty);
      await tx.insert(posReturnLines).values({
        id: newId(IdPrefix.PosReturnLine),
        returnSaleId: exchangeSaleId,
        originalSaleItemId: rl.originalSaleItemId,
        variantId: orig.variantId,
        qty: rl.qty,
        refundPaise: lineRefund,
        restock: rl.restock !== false,
      });
    }

    for (const t of collect) {
      await tx.insert(posPayments).values({
        id: newId(IdPrefix.PosPayment),
        saleId: exchangeSaleId,
        method: t.method,
        direction: 'collect',
        amountPaise: t.amountPaise,
        tenderedPaise: t.tenderedPaise ?? null,
        changePaise: t.method === 'cash' ? Math.max(0, (t.tenderedPaise ?? t.amountPaise) - t.amountPaise) : 0,
        reference: t.reference ?? null,
      });
    }
    for (const t of refund) {
      await tx.insert(posPayments).values({
        id: newId(IdPrefix.PosPayment),
        saleId: exchangeSaleId,
        method: t.method,
        direction: 'refund',
        amountPaise: t.amountPaise,
        reference: t.reference ?? null,
      });
    }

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
      taxSplitKind,
      cgstPaise: newPriced.cgstPaise,
      roundOffPaise: newPriced.roundOffPaise,
    });
    await tx.update(posSales).set({ invoiceId }).where(eq(posSales.id, exchangeSaleId));

    // Credit note against the original invoice for the returned items.
    let creditNoteId: string | null = null;
    if (original.invoiceId && refundValue > 0) {
      creditNoteId = (
        await insertCreditNote(tx, {
          parentInvoiceId: original.invoiceId,
          reason: `Exchange return: ${input.reason}`,
          issuedAt: new Date(),
          picks: await counterCreditPicks(
            tx,
            original.invoiceId,
            input.returnLines.map((l) => ({ saleItemId: l.originalSaleItemId, qty: l.qty })),
          ),
        })
      ).creditNoteId;
    }

    return { invoiceId, invoiceNumber, refundValue, newPayable: N, net, creditNoteId };
  });

  if ('replay' in result) return result.replay;

  return {
    exchangeSaleId,
    newInvoiceId: result.invoiceId,
    newInvoiceNumber: result.invoiceNumber,
    returnRefundPaise: result.refundValue,
    newPayablePaise: result.newPayable,
    netPaise: result.net,
    creditNoteId: result.creditNoteId,
  };
}

// ───────────────────────── internal writers ─────────────────────────

async function insertSaleItems(tx: Tx, saleId: string, priced: PosPricing): Promise<string[]> {
  const ids: string[] = [];
  for (const l of priced.lines) {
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
    });
  }
  return ids;
}
