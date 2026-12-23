import { accountCan } from '@/shared/retailer/store-scope.js';
import { moveDrawerCash } from '@/shared/pos/drawer.js';
import { documentPdfUrl } from '@/shared/invoicing/document-url.js';
import { recordAudit } from '@/shared/audit.js';
import { escapeLike } from '@/shared/db/like.js';
import { sum } from '@/shared/db/sum.js';
import { SCAN_TICKET_TTL_SECONDS, signScanTicket } from '@/shared/pos/scan-ticket.js';
import { closeDay, reopenDay, drawerBalance, sessionCash } from '@/shared/pos/day-session.js';
import { istDate, istDayRange } from '@/shared/time/ist.js';
import { and, desc, eq, gte, ilike, inArray, isNull, lt, or, sql, asc } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import {
  invoices,
  posDaySessions,
  posPayments,
  posReturnLines,
  posSaleItems,
  posSales,
  productListings,
  retailerAccounts,
  variants,
  drawerMovements,
} from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import {
  completePosSale,
  createPosExchange,
  createPosReturn,
  holdPosSale,
  loadReturnedByItem,
  quotePosReturn,
  quotePosSale,
  voidPosSale,
} from '@/shared/pos/create-pos-sale.js';
import { posPrinterConfigs } from '@/db/schema/index.js';
import { charsForPaper, getPrinterConfig } from '@/shared/pos/printer-config.js';
import {
  drawerKickPayload,
  openDrawerOnNetwork,
  preparePrintForSale,
  printSaleToNetwork,
  type PrintHint,
} from '@/shared/pos/printer.js';
import { assembleReceipt, renderReceiptPayloads } from '@/shared/pos/receipt.js';
import * as scanBus from '@/shared/pos/scan-bus.js';
import type {
  CreateSaleBody,
  CustomersQuery,
  DayCloseBody,
  DayCurrentQuery,
  DayOpenBody,
  DayReopenBody,
  ExchangeSaleBody,
  HoldSaleBody,
  ListSalesQuery,
  LookupQuery,
  PrinterConfigBody,
  PrintSaleBody,
  QuoteBody,
  ReceiptQuery,
  ResolveScanQuery,
  ReturnQuoteBody,
  ReturnSaleBody,
  ScanBody,
  SummaryQuery,
  VoidSaleBody,
  DrawerMovementBody,
} from './pos.validators.js';

type Auth = AccessTokenPayload;

async function getStoreId(retailerId: string): Promise<string> {
  const retailer = await db.query.retailerAccounts.findFirst({
    where: eq(retailerAccounts.id, retailerId),
  });
  if (!retailer?.storeId) throw new AppError(404, ErrorCode.NotFound, 'Store not found');
  return retailer.storeId;
}

/** Whether the caller is a manager at the till (may refund by another method and out of an empty drawer). Read from the DB, not the token. */
const isManager = (retailerId: string) => accountCan(retailerId, 'pos.manage');

// ───────────────────────── lookup (scan/search) ─────────────────────────

export async function lookup(input: { auth: Auth; query: z.infer<typeof LookupQuery> }) {
  const storeId = await getStoreId(input.auth.sub);
  const q = input.query.q.trim();

  // Exact barcode, then exact SKU — the scanner path.
  const exact = await db.query.variants.findFirst({
    where: and(
      eq(variants.storeId, storeId),
      eq(variants.isActive, true),
      or(eq(variants.barcode, q), eq(variants.sku, q)),
    ),
    with: { listing: { with: { brand: true } } },
  });
  if (exact && exact.listing.status === 'active') {
    return ok({ exact: shapeLookupRow(exact), results: [shapeLookupRow(exact)] });
  }

  // Fall back to a name/SKU contains-search across the store's active catalog.
  const listings = await db.query.productListings.findMany({
    where: and(
      eq(productListings.storeId, storeId),
      eq(productListings.status, 'active'),
      ilike(productListings.name, `%${escapeLike(q)}%`),
    ),
    with: { variants: true, brand: true },
    limit: 20,
  });
  const results: ReturnType<typeof shapeLookupRow>[] = [];
  for (const li of listings) {
    for (const v of li.variants) {
      if (!v.isActive) continue;
      results.push(
        shapeLookupRow({
          ...v,
          listing: { ...li, brand: li.brand },
        } as LookupVariant),
      );
    }
  }
  return ok({ exact: null, results: results.slice(0, 30) });
}

type LookupVariant = typeof variants.$inferSelect & {
  listing: {
    id: string;
    name: string;
    status: string;
    hsn: string | null;
    galleryUrls: string[] | null;
    brand: { name: string } | null;
  };
};

function shapeLookupRow(v: LookupVariant) {
  return {
    variantId: v.id,
    listingId: v.listing.id,
    name: v.listing.name,
    brand: v.listing.brand?.name ?? null,
    attributesLabel: v.attributesLabel,
    sku: v.sku,
    barcode: v.barcode,
    hsn: v.listing.hsn,
    pricePaise: v.pricePaise,
    compareAtPaise: v.compareAtPrice ?? null,
    availableQty: v.stock - v.reserved,
    // Prefer the variant's own image; fall back to the listing gallery so products whose
    // variants have no dedicated photo still show one.
    imageUrl: v.imageUrls?.[0] ?? v.listing.galleryUrls?.[0] ?? null,
  };
}

// ───────────────────────── QR scan → register ─────────────────────────

/** QR payload prefix for an app-scannable variant tag (printed by the labels tab). */
const VARIANT_QR_PREFIX = 'cx:v:';

/**
 * Resolve a scanned code to a shaped product row within the caller's store.
 * `cx:v:<variantId>` is the app-specific QR; anything else falls back to the exact
 * barcode/SKU match so a generic Code128 label still resolves.
 */
async function resolveVariantRow(storeId: string, code: string) {
  const trimmed = code.trim();
  const byId = trimmed.startsWith(VARIANT_QR_PREFIX);
  const variantId = byId ? trimmed.slice(VARIANT_QR_PREFIX.length) : null;

  const variant = await db.query.variants.findFirst({
    where: and(
      eq(variants.storeId, storeId),
      eq(variants.isActive, true),
      byId
        ? eq(variants.id, variantId!)
        : or(eq(variants.barcode, trimmed), eq(variants.sku, trimmed)),
    ),
    with: { listing: { with: { brand: true } } },
  });
  if (!variant || variant.listing.status !== 'active') return null;
  return shapeLookupRow(variant);
}

export async function resolveScan(input: { auth: Auth; query: z.infer<typeof ResolveScanQuery> }) {
  const storeId = await getStoreId(input.auth.sub);
  const row = await resolveVariantRow(storeId, input.query.code);
  if (!row) throw new AppError(404, ErrorCode.NotFound, 'No product for that code');
  return ok({ row });
}

/** A 60-second ticket that opens the register's scan stream (see shared/pos/scan-ticket.ts). */
export async function scanStreamTicket(input: { auth: Auth }) {
  return ok({ ticket: signScanTicket(input.auth.sub), expiresInSeconds: SCAN_TICKET_TTL_SECONDS });
}

export async function listRegisters(input: { auth: Auth }) {
  const storeId = await getStoreId(input.auth.sub);
  return ok({ registers: scanBus.listByStore(storeId) });
}

export async function pushScan(input: { auth: Auth; body: z.infer<typeof ScanBody> }) {
  const storeId = await getStoreId(input.auth.sub);
  // Re-shape from the variant id so price/stock are authoritative at push time.
  const row = await resolveVariantRow(storeId, `${VARIANT_QR_PREFIX}${input.body.variantId}`);
  if (!row) throw new AppError(404, ErrorCode.NotFound, 'Variant not found');
  // One SSE frame per unit — the web cart's addRow increments qty per frame.
  let delivered = 0;
  for (let i = 0; i < input.body.qty; i++) {
    delivered = scanBus.publish(storeId, row, input.body.target);
  }
  return ok({ delivered });
}

// ───────────────────────── quote ─────────────────────────

export async function quote(input: { auth: Auth; body: z.infer<typeof QuoteBody> }) {
  const storeId = await getStoreId(input.auth.sub);
  const result = await quotePosSale(db, {
    storeId,
    lines: input.body.lines,
    ...(input.body.billDiscountPaise !== undefined && { billDiscountPaise: input.body.billDiscountPaise }),
    ...(input.body.pricingMode !== undefined && { pricingMode: input.body.pricingMode }),
  });
  return ok(result);
}

// ───────────────────────── create / hold ─────────────────────────

export async function createSale(input: { auth: Auth; body: z.infer<typeof CreateSaleBody> }) {
  const storeId = await getStoreId(input.auth.sub);
  const result = await completePosSale(db, {
    storeId,
    cashierAccountId: input.auth.sub,
    idempotencyKey: input.body.idempotencyKey,
    ...(input.body.holdSaleId !== undefined && { holdSaleId: input.body.holdSaleId }),
    ...(input.body.customer !== undefined && { customer: input.body.customer }),
    ...(input.body.pricingMode !== undefined && { pricingMode: input.body.pricingMode }),
    ...(input.body.billDiscountPaise !== undefined && { billDiscountPaise: input.body.billDiscountPaise }),
    ...(input.body.note !== undefined && { note: input.body.note }),
    lines: input.body.lines,
    tenders: input.body.tenders,
  });

  // Printing/drawer are opt-in per store. Skip on idempotent replay so a retried request never
  // double-prints or re-kicks the drawer. `preparePrintForSale` never throws — a print failure
  // must not fail the already-settled sale.
  let print: PrintHint | null = null;
  if (!result.alreadyExisted) {
    const config = await getPrinterConfig(db, storeId);
    print = await preparePrintForSale(db, {
      storeId,
      saleId: result.saleId,
      config,
      tenderMethods: input.body.tenders.map((t) => t.method),
    });
  }
  return ok({ ...result, print });
}

export async function holdSale(input: { auth: Auth; body: z.infer<typeof HoldSaleBody> }) {
  const storeId = await getStoreId(input.auth.sub);
  const result = await holdPosSale(db, {
    storeId,
    cashierAccountId: input.auth.sub,
    idempotencyKey: input.body.idempotencyKey,
    ...(input.body.customer !== undefined && { customer: input.body.customer }),
    ...(input.body.pricingMode !== undefined && { pricingMode: input.body.pricingMode }),
    ...(input.body.billDiscountPaise !== undefined && { billDiscountPaise: input.body.billDiscountPaise }),
    ...(input.body.note !== undefined && { note: input.body.note }),
    lines: input.body.lines,
  });
  return ok(result);
}

export async function voidSale(input: { auth: Auth; id: string; body: z.infer<typeof VoidSaleBody> }) {
  const storeId = await getStoreId(input.auth.sub);
  const result = await voidPosSale(db, {
    storeId,
    saleId: input.id,
    actorId: input.auth.sub,
    reason: input.body.reason,
    canOverride: await isManager(input.auth.sub),
  });
  return ok(result);
}

export async function returnSale(input: { auth: Auth; id: string; body: z.infer<typeof ReturnSaleBody> }) {
  const storeId = await getStoreId(input.auth.sub);
  const result = await createPosReturn(db, {
    storeId,
    cashierAccountId: input.auth.sub,
    idempotencyKey: input.body.idempotencyKey,
    originalSaleId: input.id,
    reason: input.body.reason,
    lines: input.body.lines,
    refundTenders: input.body.refundTenders,
    canOverride: await isManager(input.auth.sub),
  });
  return ok(result);
}

export async function quoteReturn(input: { auth: Auth; id: string; body: z.infer<typeof ReturnQuoteBody> }) {
  const storeId = await getStoreId(input.auth.sub);
  return ok(await quotePosReturn(db, { storeId, originalSaleId: input.id, lines: input.body.lines }));
}

export async function exchangeSale(input: { auth: Auth; id: string; body: z.infer<typeof ExchangeSaleBody> }) {
  const storeId = await getStoreId(input.auth.sub);
  const result = await createPosExchange(db, {
    storeId,
    cashierAccountId: input.auth.sub,
    idempotencyKey: input.body.idempotencyKey,
    originalSaleId: input.id,
    reason: input.body.reason,
    returnLines: input.body.returnLines,
    newLines: input.body.newLines,
    collectTenders: input.body.collectTenders,
    refundTenders: input.body.refundTenders,
    pricingMode: input.body.pricingMode,
    canOverride: await isManager(input.auth.sub),
  });
  return ok(result);
}

// ───────────────────────── reads ─────────────────────────

export async function listSales(input: { auth: Auth; query: z.infer<typeof ListSalesQuery> }) {
  const storeId = await getStoreId(input.auth.sub);
  const { query } = input;

  const filters = [eq(posSales.storeId, storeId)];
  filters.push(query.status ? eq(posSales.status, query.status) : eq(posSales.status, 'completed'));
  if (query.from) filters.push(gte(posSales.completedAt, new Date(query.from)));
  if (query.to) filters.push(lt(posSales.completedAt, new Date(query.to)));
  if (query.cashierId) filters.push(eq(posSales.cashierAccountId, query.cashierId));

  let saleIdsFromInvoice: string[] | null = null;
  if (query.q) {
    const inv = await db
      .select({ posSaleId: invoices.posSaleId })
      .from(invoices)
      .where(and(eq(invoices.storeId, storeId), ilike(invoices.invoiceNumber, `%${escapeLike(query.q)}%`)));
    saleIdsFromInvoice = inv.map((r) => r.posSaleId).filter((x): x is string => Boolean(x));
    if (saleIdsFromInvoice.length === 0) return ok({ rows: [], total: 0 });
    filters.push(inArray(posSales.id, saleIdsFromInvoice));
  }

  const rows = await db.query.posSales.findMany({
    where: and(...filters),
    orderBy: desc(posSales.completedAt),
    limit: query.limit,
    offset: query.offset,
    with: { invoice: { columns: { invoiceNumber: true, pdfUrl: true, pdfKey: true } } },
  });
  const countRows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(posSales)
    .where(and(...filters));

  const shaped = await Promise.all(
    rows.map(async (r) => shapeSaleRow(r, r.invoice ? await documentPdfUrl(r.invoice) : null)),
  );
  return ok({ rows: shaped, total: countRows[0]?.count ?? 0 });
}

export async function getSale(input: { auth: Auth; id: string }) {
  const storeId = await getStoreId(input.auth.sub);
  const sale = await db.query.posSales.findFirst({
    where: and(eq(posSales.id, input.id), eq(posSales.storeId, storeId)),
    with: {
      items: true,
      payments: true,
      returnLines: true,
      invoice: { columns: { id: true, invoiceNumber: true, pdfUrl: true, pdfKey: true } },
    },
  });
  if (!sale) throw new AppError(404, ErrorCode.NotFound, 'Sale not found');
  // Per original line: how much has already come back through completed returns / exchanges, so
  // the app can cap the return qty picker (the server enforces it regardless, 409).
  const returned = await loadReturnedByItem(
    db,
    sale.items.map((i) => i.id),
  );
  const { invoice, ...saleRest } = sale;
  return ok({
    ...saleRest,
    invoice: invoice
      ? { id: invoice.id, invoiceNumber: invoice.invoiceNumber, pdfUrl: await documentPdfUrl(invoice) }
      : null,
    items: sale.items.map((i) => {
      const returnedQty = returned.get(i.id)?.qty ?? 0;
      return { ...i, returnedQty, returnableQty: Math.max(0, i.qty - returnedQty) };
    }),
  });
}

export async function listHeld(input: { auth: Auth }) {
  const storeId = await getStoreId(input.auth.sub);
  const rows = await db.query.posSales.findMany({
    where: and(eq(posSales.storeId, storeId), eq(posSales.status, 'held')),
    orderBy: desc(posSales.heldAt),
    with: { items: { columns: { id: true } } },
  });
  return ok(
    rows.map((r) => ({
      id: r.id,
      note: r.note,
      customerName: r.customerNameSnap,
      itemCount: r.items.length,
      payablePaise: r.payablePaise,
      heldAt: r.heldAt?.toISOString() ?? null,
    })),
  );
}

/**
 * DELETE /retailer/pos/sales/:id — discard a PARKED bill. Only `held` sales qualify: a held
 * bill has moved no stock, taken no payment and consumed no invoice number, so there is
 * nothing to reverse — the row (and its lines) is simply removed. Completed / voided sales
 * are immutable here (use void / return / exchange), hence 409.
 */
export async function discardHeld(input: { auth: Auth; id: string }) {
  const storeId = await getStoreId(input.auth.sub);
  const manager = await isManager(input.auth.sub);
  return await db.transaction(async (tx) => {
    const [sale] = await tx
      .select({ id: posSales.id, status: posSales.status, cashierAccountId: posSales.cashierAccountId })
      .from(posSales)
      .where(and(eq(posSales.id, input.id), eq(posSales.storeId, storeId)))
      .for('update');
    if (!sale) throw new AppError(404, ErrorCode.NotFound, 'Held bill not found');
    if (sale.status !== 'held') {
      throw new AppError(
        409,
        ErrorCode.InvalidState,
        `Only a held bill can be discarded (this sale is ${sale.status})`,
      );
    }
    // A parked bill is its cashier's: another till hand may not bin it, a manager may.
    if (sale.cashierAccountId !== input.auth.sub && !manager) {
      throw AppError.forbidden('Only the cashier who parked this bill, or a manager, can discard it');
    }
    await tx.delete(posSaleItems).where(eq(posSaleItems.saleId, sale.id));
    await tx.delete(posSales).where(eq(posSales.id, sale.id));
    await recordAudit(
      {
        actor: { kind: 'retailer', sub: input.auth.sub },
        action: 'pos.held.discard',
        resourceKind: 'pos_sale',
        resourceId: sale.id,
        after: { parkedBy: sale.cashierAccountId },
      },
      { tx },
    );
    return ok({ id: sale.id, discarded: true });
  });
}

export async function listCustomers(input: { auth: Auth; query: z.infer<typeof CustomersQuery> }) {
  const storeId = await getStoreId(input.auth.sub);
  const rows = await db.query.posCustomers.findMany({
    where: (c, { and: a, eq: e, ilike: il }) =>
      a(e(c.storeId, storeId), il(c.phone, `%${escapeLike(input.query.phone)}%`)),
    limit: 10,
  });
  return ok(rows);
}

export async function getSaleInvoice(input: { auth: Auth; id: string }) {
  const storeId = await getStoreId(input.auth.sub);
  const sale = await db.query.posSales.findFirst({
    where: and(eq(posSales.id, input.id), eq(posSales.storeId, storeId)),
    with: { invoice: true },
  });
  if (!sale?.invoice) throw new AppError(404, ErrorCode.NotFound, 'Invoice not found');
  return ok({
    id: sale.invoice.id,
    number: sale.invoice.invoiceNumber,
    pdfUrl: await documentPdfUrl(sale.invoice),
  });
}

type DaySessionRow = typeof posDaySessions.$inferSelect;
function shapeSession(s: DaySessionRow) {
  return {
    id: s.id,
    businessDate: s.businessDate,
    status: s.status,
    openingFloatPaise: s.openingFloatPaise,
    openedAt: s.openedAt ? s.openedAt.toISOString() : null,
    closedAt: s.closedAt ? s.closedAt.toISOString() : null,
    countedCashPaise: s.countedCashPaise,
    expectedCashPaise: s.expectedCashPaise,
    cashVariancePaise: s.cashVariancePaise,
    unreconciled: s.unreconciled,
    note: s.note,
  };
}

const findSession = (storeId: string, businessDate: string) =>
  db.query.posDaySessions.findFirst({
    where: and(eq(posDaySessions.storeId, storeId), eq(posDaySessions.businessDate, businessDate)),
  });

/**
 * The drawer figures of a business date. The count is blind: while the day is open the expected cash is withheld
 * (null), so whoever counts the drawer cannot be steered by it. A date nothing happened on reports zeros.
 */
async function drawerFigures(session: DaySessionRow | undefined) {
  const figures = (collected: number | null, refunded: number | null, paidIn: number | null, paidOut: number | null, expected: number | null) => ({
    cashCollectedPaise: collected,
    cashRefundedPaise: refunded,
    cashPaidInPaise: paidIn,
    cashPaidOutPaise: paidOut,
    expectedCashPaise: expected,
  });
  if (!session) return figures(0, 0, 0, 0, 0);
  if (session.status === 'open') return figures(null, null, null, null, null);
  const c = await sessionCash(db, session.id);
  return figures(c.collectedPaise, c.refundedPaise, c.paidInPaise, c.paidOutPaise, drawerBalance(session.openingFloatPaise, c));
}

const retailerActor = (auth: Auth) => ({ kind: 'retailer' as const, sub: auth.sub });

export async function listDrawerMovements(input: { auth: Auth; query: z.infer<typeof DayCurrentQuery> }) {
  const storeId = await getStoreId(input.auth.sub);
  const session = await findSession(storeId, input.query.date ?? istDate(new Date()));
  if (!session) return ok([]);
  return ok(
    await db.query.drawerMovements.findMany({
      where: eq(drawerMovements.daySessionId, session.id),
      orderBy: asc(drawerMovements.createdAt),
    }),
  );
}

export async function addDrawerMovement(input: { auth: Auth; body: z.infer<typeof DrawerMovementBody> }) {
  const storeId = await getStoreId(input.auth.sub);
  return db.transaction(async (tx) => {
    const { movement, replayed } = await moveDrawerCash(tx, { ...input.body, storeId, actorId: input.auth.sub });
    if (!replayed) await recordAudit(
      { actor: retailerActor(input.auth), action: 'pos.drawer.move', resourceKind: 'drawer_movement', resourceId: movement.id, after: movement },
      { tx },
    );
    return ok(movement);
  });
}

export async function dayCurrent(input: { auth: Auth; query: z.infer<typeof DayCurrentQuery> }) {
  const storeId = await getStoreId(input.auth.sub);
  const dayStr = input.query.date ?? istDate(new Date());
  const session = await findSession(storeId, dayStr);
  return ok({ date: dayStr, session: session ? shapeSession(session) : null, ...(await drawerFigures(session)) });
}

export async function dayOpen(input: { auth: Auth; body: z.infer<typeof DayOpenBody> }) {
  const storeId = await getStoreId(input.auth.sub);
  const today = istDate(new Date());
  if (input.body.date !== undefined && input.body.date !== today) {
    throw new AppError(409, ErrorCode.InvalidState, `Only today (${today}) can be opened.`);
  }
  const row = await db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(posDaySessions)
      .values({
        id: newId(IdPrefix.PosDaySession),
        storeId,
        businessDate: today,
        status: 'open',
        openedByAccountId: input.auth.sub,
        openingFloatPaise: input.body.openingFloatPaise,
      })
      .onConflictDoNothing({ target: [posDaySessions.storeId, posDaySessions.businessDate] })
      .returning();
    if (!inserted) {
      throw new AppError(
        409,
        ErrorCode.InvalidState,
        `The day ${today} is already open (the first sale opens it with no float).`,
      );
    }
    await recordAudit(
      {
        actor: retailerActor(input.auth),
        action: 'pos.day.open',
        resourceKind: 'pos_day_session',
        resourceId: inserted.id,
        after: { businessDate: today, openingFloatPaise: input.body.openingFloatPaise },
      },
      { tx },
    );
    return inserted;
  });
  return ok(shapeSession(row));
}

export async function dayClose(input: { auth: Auth; body: z.infer<typeof DayCloseBody> }) {
  const storeId = await getStoreId(input.auth.sub);
  const dayStr = input.body.date ?? istDate(new Date());
  const session = await findSession(storeId, dayStr);
  if (!session) throw new AppError(404, ErrorCode.NotFound, `No day to close for ${dayStr}.`);
  const row = await db.transaction(async (tx) => {
    const closed = await closeDay(tx, session.id, {
      closedByAccountId: input.auth.sub,
      countedCashPaise: input.body.countedCashPaise,
      note: input.body.note ?? null,
    });
    await recordAudit(
      {
        actor: retailerActor(input.auth),
        action: 'pos.day.close',
        resourceKind: 'pos_day_session',
        resourceId: closed.id,
        after: {
          businessDate: dayStr,
          countedCashPaise: closed.countedCashPaise,
          expectedCashPaise: closed.expectedCashPaise,
          cashVariancePaise: closed.cashVariancePaise,
        },
      },
      { tx },
    );
    return closed;
  });
  return ok(shapeSession(row));
}

/** A manager takes today back out of "closed" for a late sale or a correction; the reason is audited. */
export async function dayReopen(input: { auth: Auth; body: z.infer<typeof DayReopenBody> }) {
  const storeId = await getStoreId(input.auth.sub);
  const today = istDate(new Date());
  const session = await findSession(storeId, today);
  if (!session) throw new AppError(404, ErrorCode.NotFound, `There is no closed day for ${today}.`);
  const row = await db.transaction(async (tx) => {
    const reopened = await reopenDay(tx, session.id);
    await recordAudit(
      {
        actor: retailerActor(input.auth),
        action: 'pos.day.reopen',
        resourceKind: 'pos_day_session',
        resourceId: reopened.id,
        before: {
          countedCashPaise: session.countedCashPaise,
          expectedCashPaise: session.expectedCashPaise,
          cashVariancePaise: session.cashVariancePaise,
        },
        note: input.body.reason,
      },
      { tx },
    );
    return reopened;
  });
  return ok(shapeSession(row));
}

export async function daySummary(input: { auth: Auth; query: z.infer<typeof SummaryQuery> }) {
  const storeId = await getStoreId(input.auth.sub);
  const dayStr = input.query.date ?? istDate(new Date());
  const { start, end } = istDayRange(dayStr);
  const completedWindow = and(
    eq(posSales.storeId, storeId),
    eq(posSales.status, 'completed'),
    gte(posSales.completedAt, start),
    lt(posSales.completedAt, end),
  );

  const sales = await db.query.posSales.findMany({
    where: completedWindow,
    columns: {
      id: true,
      payablePaise: true,
      taxableValuePaise: true,
      taxPaise: true,
      cgstPaise: true,
      sgstPaise: true,
      igstPaise: true,
      lineDiscountPaise: true,
      billDiscountPaise: true,
      roundOffPaise: true,
      changePaise: true,
      originalSaleId: true,
    },
    with: { items: { columns: { qty: true } } },
  });

  const saleIds = sales.map((s) => s.id);
  const tenders =
    saleIds.length === 0
      ? []
      : await db
          .select({
            method: posPayments.method,
            direction: posPayments.direction,
            total: sum(posPayments.amountPaise),
          })
          .from(posPayments)
          .where(inArray(posPayments.saleId, saleIds))
          .groupBy(posPayments.method, posPayments.direction);

  const byTender: Record<string, number> = { cash: 0, card: 0, upi: 0 };
  const byTenderNet: Record<string, { collected: number; refunded: number; net: number }> = {
    cash: { collected: 0, refunded: 0, net: 0 },
    card: { collected: 0, refunded: 0, net: 0 },
    upi: { collected: 0, refunded: 0, net: 0 },
  };
  let refundTotal = 0;
  for (const t of tenders) {
    const b = byTenderNet[t.method] ?? { collected: 0, refunded: 0, net: 0 };
    if (t.direction === 'refund') {
      refundTotal += t.total;
      b.refunded += t.total;
    } else {
      byTender[t.method] = (byTender[t.method] ?? 0) + t.total;
      b.collected += t.total;
    }
    b.net = b.collected - b.refunded;
    byTenderNet[t.method] = b;
  }

  const saleRows = sales.filter((s) => !s.originalSaleId);
  const exchangeRows = sales.filter((s) => s.originalSaleId && s.items.length > 0);
  const returnRows = sales.filter((s) => s.originalSaleId && s.items.length === 0);
  const itemsSold = [...saleRows, ...exchangeRows].reduce(
    (s, r) => s + r.items.reduce((a, i) => a + i.qty, 0),
    0,
  );
  // Returns and exchanges are stored signed (a return is negative, an exchange its net), so what the day took is the
  // plain sum of what every completed row says it was worth: refunds are already in it, not to be taken off again.
  const positiveGross = saleRows.reduce((s, r) => s + r.payablePaise, 0);
  const netSalesPaise = sales.reduce((s, r) => s + r.payablePaise, 0);

  const voided = await db.query.posSales.findMany({
    where: and(
      eq(posSales.storeId, storeId),
      eq(posSales.status, 'voided'),
      gte(posSales.voidedAt, start),
      lt(posSales.voidedAt, end),
    ),
    columns: { id: true, payablePaise: true },
  });

  // Hourly revenue (pure sales only), bucketed by IST hour-of-day.
  const hourlyRows = await db
    .select({
      hour: sql<number>`extract(hour from ${posSales.completedAt} at time zone 'Asia/Kolkata')::int`,
      salesCount: sql<number>`count(*)::int`,
      revenuePaise: sum(posSales.payablePaise),
    })
    .from(posSales)
    .where(and(completedWindow, isNull(posSales.originalSaleId)))
    .groupBy(sql`extract(hour from ${posSales.completedAt} at time zone 'Asia/Kolkata')`);
  const hourly = Array.from({ length: 24 }, (_, h) => {
    const r = hourlyRows.find((x) => x.hour === h);
    return { hour: h, salesCount: r?.salesCount ?? 0, revenuePaise: r?.revenuePaise ?? 0 };
  });

  // Units sold less units taken back, and what was paid for them less what was refunded: a product returned in full
  // does not rank as a best seller.
  const soldByListing = saleIds.length === 0
    ? []
    : await db
        .select({
          listingId: posSaleItems.listingId,
          name: sql<string>`max(${posSaleItems.listingNameSnap})`,
          qty: sum(posSaleItems.qty),
          revenuePaise: sum(posSaleItems.linePayablePaise),
        })
        .from(posSaleItems)
        .where(inArray(posSaleItems.saleId, saleIds))
        .groupBy(posSaleItems.listingId);
  const reversalIds = sales.filter((s) => s.originalSaleId).map((s) => s.id);
  const takenBack = reversalIds.length === 0
    ? []
    : await db
        .select({
          listingId: posSaleItems.listingId,
          qty: sum(posReturnLines.qty),
          refundPaise: sum(posReturnLines.refundPaise),
        })
        .from(posReturnLines)
        .innerJoin(posSaleItems, eq(posSaleItems.id, posReturnLines.originalSaleItemId))
        .where(inArray(posReturnLines.returnSaleId, reversalIds))
        .groupBy(posSaleItems.listingId);
  const backBy = new Map(takenBack.map((r) => [r.listingId, r]));
  const topProducts = soldByListing
    .map((r) => ({
      name: r.name,
      qty: r.qty - (backBy.get(r.listingId)?.qty ?? 0),
      revenuePaise: r.revenuePaise - (backBy.get(r.listingId)?.refundPaise ?? 0),
    }))
    .filter((p) => p.qty > 0)
    .sort((x, y) => y.qty - x.qty)
    .slice(0, 8);

  const byCashier = await db
    .select({
      cashierId: posSales.cashierAccountId,
      name: sql<string>`max(${retailerAccounts.legalName})`,
      saleCount: sql<number>`count(*)::int`,
      revenuePaise: sum(posSales.payablePaise),
    })
    .from(posSales)
    .leftJoin(retailerAccounts, eq(retailerAccounts.id, posSales.cashierAccountId))
    .where(and(completedWindow, isNull(posSales.originalSaleId)))
    .groupBy(posSales.cashierAccountId)
    .orderBy(sql`sum(${posSales.payablePaise}) desc`);

  const session = await findSession(storeId, dayStr);
  const drawer = await drawerFigures(session);

  return ok({
    date: dayStr,
    saleCount: saleRows.length,
    returnCount: returnRows.length,
    exchangeCount: exchangeRows.length,
    voidCount: voided.length,
    voidedPaise: voided.reduce((s, r) => s + r.payablePaise, 0),
    itemCount: itemsSold,
    // Finance
    grossPayablePaise: positiveGross,
    netSalesPaise,
    taxableValuePaise: sales.reduce((s, r) => s + r.taxableValuePaise, 0),
    taxPaise: sales.reduce((s, r) => s + r.taxPaise, 0),
    cgstPaise: sales.reduce((s, r) => s + r.cgstPaise, 0),
    sgstPaise: sales.reduce((s, r) => s + r.sgstPaise, 0),
    igstPaise: sales.reduce((s, r) => s + r.igstPaise, 0),
    discountsPaise: sales.reduce((s, r) => s + r.lineDiscountPaise + r.billDiscountPaise, 0),
    roundOffPaise: sales.reduce((s, r) => s + r.roundOffPaise, 0),
    changeGivenPaise: sales.reduce((s, r) => s + r.changePaise, 0),
    refundsPaise: refundTotal,
    avgSalePaise: saleRows.length > 0 ? Math.round(positiveGross / saleRows.length) : 0,
    avgBasketItems:
      saleRows.length + exchangeRows.length > 0
        ? Math.round((itemsSold / (saleRows.length + exchangeRows.length)) * 10) / 10
        : 0,
    // Breakdowns
    byTender,
    byTenderNet,
    hourly,
    topProducts,
    byCashier,
    // Cash session
    session: session ? shapeSession(session) : null,
    ...drawer,
  });
}

// ───────────────────────── printer / cash drawer ─────────────────────────

export async function getPrinter(input: { auth: Auth }) {
  const storeId = await getStoreId(input.auth.sub);
  return ok(await getPrinterConfig(db, storeId));
}

export async function putPrinter(input: { auth: Auth; body: z.infer<typeof PrinterConfigBody> }) {
  const storeId = await getStoreId(input.auth.sub);
  const b = input.body;
  // If the paper width changes without an explicit charsPerLine, derive the sensible default.
  const charsPerLine =
    b.charsPerLine ?? (b.paperWidth !== undefined ? charsForPaper(b.paperWidth) : undefined);

  const patch: Record<string, unknown> = { updatedAt: new Date() };
  const set = (k: string, v: unknown) => {
    if (v !== undefined) patch[k] = v;
  };
  set('enabled', b.enabled);
  set('connection', b.connection);
  set('host', b.host);
  set('port', b.port);
  set('paperWidth', b.paperWidth);
  set('charsPerLine', charsPerLine);
  set('copies', b.copies);
  set('headerText', b.headerText);
  set('footerText', b.footerText);
  set('showGstBreakup', b.showGstBreakup);
  set('showQr', b.showQr);
  set('autoPrintOnSale', b.autoPrintOnSale);
  set('cashDrawerEnabled', b.cashDrawerEnabled);
  set('cashDrawerPin', b.cashDrawerPin);
  set('cashDrawerOnlyOnCash', b.cashDrawerOnlyOnCash);
  set('cashDrawerOnSale', b.cashDrawerOnSale);

  await db
    .insert(posPrinterConfigs)
    .values({ storeId, ...patch })
    .onConflictDoUpdate({ target: posPrinterConfigs.storeId, set: patch });
  await recordAudit({
    actor: { kind: 'retailer', sub: input.auth.sub },
    action: 'pos.printer.config',
    resourceKind: 'store',
    resourceId: storeId,
    after: { connection: b.connection, host: b.host, port: b.port, enabled: b.enabled },
  });

  return ok(await getPrinterConfig(db, storeId));
}

export async function getReceipt(input: {
  auth: Auth;
  id: string;
  query: z.infer<typeof ReceiptQuery>;
}) {
  const storeId = await getStoreId(input.auth.sub);
  // The GST invoice PDF is the existing artifact — just hand back its stored URL.
  if (input.query.format === 'pdf') {
    return getSaleInvoice({ auth: input.auth, id: input.id });
  }
  const config = await getPrinterConfig(db, storeId);
  const receipt = await assembleReceipt(db, { storeId, saleId: input.id, config });
  if (!receipt) throw new AppError(404, ErrorCode.NotFound, 'Sale not found');
  if (input.query.format === 'json') return ok(receipt);

  const payloads = renderReceiptPayloads(receipt, { copies: config.copies, drawerKickPin: null });
  if (input.query.format === 'text') return ok({ text: payloads.text });
  return ok({
    escposBase64: payloads.escposBase64,
    paperWidth: config.paperWidth,
    charsPerLine: config.charsPerLine,
  });
}

export async function printSale(input: {
  auth: Auth;
  id: string;
  body: z.infer<typeof PrintSaleBody>;
}) {
  const storeId = await getStoreId(input.auth.sub);
  const config = await getPrinterConfig(db, storeId);
  if (!config.enabled) {
    throw new AppError(409, ErrorCode.InvalidState, 'Printing is not enabled for this store');
  }
  const openDrawer = input.body.openDrawer ?? false;

  // Client/browser terminals print device-side — return the payload rather than doing I/O.
  if (config.connection !== 'network') {
    const receipt = await assembleReceipt(db, { storeId, saleId: input.id, config });
    if (!receipt) throw new AppError(404, ErrorCode.NotFound, 'Sale not found');
    const kickPin = openDrawer && config.cashDrawerEnabled ? config.cashDrawerPin : null;
    const payloads = renderReceiptPayloads(receipt, { copies: config.copies, drawerKickPin: kickPin });
    return ok({
      connection: config.connection,
      escposBase64: payloads.escposBase64,
      receiptText: payloads.text,
    });
  }

  const result = await printSaleToNetwork(db, { storeId, saleId: input.id, config, openDrawer });
  return ok(result);
}

export async function openDrawer(input: { auth: Auth }) {
  const storeId = await getStoreId(input.auth.sub);
  const config = await getPrinterConfig(db, storeId);
  if (!config.enabled || !config.cashDrawerEnabled) {
    throw new AppError(409, ErrorCode.InvalidState, 'Cash drawer is not enabled for this store');
  }
  // A drawer opened with no sale is how cash leaves unseen, so every no-sale open leaves a trail.
  await recordAudit({
    actor: { kind: 'retailer', sub: input.auth.sub },
    action: 'pos.drawer.open',
    resourceKind: 'store',
    resourceId: storeId,
  });
  if (config.connection === 'network') {
    return ok(await openDrawerOnNetwork(config));
  }
  return ok({ connection: config.connection, drawerKickBase64: drawerKickPayload(config) });
}

// ───────────────────────── shapers ─────────────────────────

function shapeSaleRow(
  row: typeof posSales.$inferSelect & {
    invoice: { invoiceNumber: string } | null;
  },
  pdfUrl: string | null,
) {
  return {
    id: row.id,
    status: row.status,
    invoiceNumber: row.invoice?.invoiceNumber ?? null,
    pdfUrl,
    customerName: row.customerNameSnap,
    customerPhone: row.customerPhoneSnap,
    payablePaise: row.payablePaise,
    taxPaise: row.taxPaise,
    isReturn: Boolean(row.originalSaleId),
    completedAt: row.completedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}
