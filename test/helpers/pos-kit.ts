/**
 * POS test kit: a store with POS billing on, its owner / manager / staff accounts, a few variants, and one-line
 * helpers that drive the REAL counter endpoints (quote → sale → return → exchange → void → day close).
 */
import { expect } from 'vitest';
import type { buildApp } from '@/app.js';
import { newId } from '@/shared/ids.js';
import { gstinCheckChar } from '@/shared/validation/gstin.js';
import { bearer, makeAccount, makeStore, makeVariant } from './retailer-fixtures.js';

type App = ReturnType<typeof buildApp>;
type InjectRes = { statusCode: number; body: string };

export const posData = (res: InjectRes) => JSON.parse(res.body).data;
export const posError = (res: InjectRes) => JSON.parse(res.body).error as { code: string; message: string };

export type PosWorld = {
  app: App;
  storeId: string;
  owner: { id: string; token: string };
  manager: { id: string; token: string };
  staff: { id: string; token: string };
  variantId: string;
  listingId: string;
};

export async function makePosWorld(
  app: App,
  opts: { pricePaise?: number; stock?: number } = {},
): Promise<PosWorld> {
  const storeId = await makeStore({ posBillingEnabled: true });
  const owner = await makeAccount(storeId, 'owner');
  const manager = await makeAccount(storeId, 'manager');
  const staff = await makeAccount(storeId, 'staff');
  const { variantId, listingId } = await makeVariant(storeId, {
    stock: opts.stock ?? 100,
    pricePaise: opts.pricePaise ?? 50_000,
  });
  return { app, storeId, owner, manager, staff, variantId, listingId };
}

/** A further variant in the same store. */
export async function addVariant(world: PosWorld, pricePaise: number, stock = 100) {
  return makeVariant(world.storeId, { stock, pricePaise });
}

export const posCall = (
  world: PosWorld,
  token: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  payload?: unknown,
) =>
  world.app.inject({
    method,
    url: `/api/v1/retailer/pos${path}`,
    headers: bearer(token),
    ...(payload !== undefined && { payload: payload as object }),
  });

export const idemKey = () => newId('idem');

export type SaleOpts = {
  token?: string;
  lines?: Array<{ variantId: string; qty: number; lineDiscountPaise?: number }>;
  billDiscountPaise?: number;
  customer?: { id?: string; name?: string | null; phone?: string | null; gstin?: string | null };
  method?: 'cash' | 'card' | 'upi';
  key?: string;
  pricingMode?: 'tax_inclusive' | 'tax_exclusive';
  holdSaleId?: string;
};

/** Ring a sale paid in full by one tender. Returns the raw response. */
export async function sellRaw(world: PosWorld, o: SaleOpts = {}) {
  const token = o.token ?? world.owner.token;
  const lines = o.lines ?? [{ variantId: world.variantId, qty: 1 }];
  const quote = await posCall(world, token, 'POST', '/quote', {
    lines,
    ...(o.billDiscountPaise !== undefined && { billDiscountPaise: o.billDiscountPaise }),
    ...(o.pricingMode && { pricingMode: o.pricingMode }),
  });
  if (quote.statusCode !== 200) return quote;
  const payable = posData(quote).payablePaise as number;
  const method = o.method ?? 'cash';
  return posCall(world, token, 'POST', '/sales', {
    idempotencyKey: o.key ?? idemKey(),
    lines,
    ...(o.billDiscountPaise !== undefined && { billDiscountPaise: o.billDiscountPaise }),
    ...(o.customer && { customer: o.customer }),
    ...(o.pricingMode && { pricingMode: o.pricingMode }),
    ...(o.holdSaleId && { holdSaleId: o.holdSaleId }),
    tenders: [{ method, amountPaise: payable, tenderedPaise: payable }],
  });
}

/** Ring a sale and insist it succeeded. */
export async function sell(world: PosWorld, o: SaleOpts = {}) {
  const res = await sellRaw(world, o);
  expect(res.statusCode, res.body).toBe(200);
  return posData(res) as { saleId: string; invoiceId: string; invoiceNumber: string; payablePaise: number };
}

export async function getSale(world: PosWorld, saleId: string, token = world.owner.token) {
  const res = await posCall(world, token, 'GET', `/sales/${saleId}`);
  expect(res.statusCode, res.body).toBe(200);
  return posData(res) as {
    id: string;
    status: string;
    payablePaise: number;
    items: Array<{ id: string; variantId: string; qty: number; netLinePaise: number; returnableQty: number }>;
  };
}

/** Return `qty` of the sale's first line, refunding in cash what the server expects (read from a refund quote). */
export async function returnRaw(
  world: PosWorld,
  saleId: string,
  o: { qty?: number; token?: string; key?: string; method?: 'cash' | 'card' | 'upi'; refundPaise?: number } = {},
) {
  const token = o.token ?? world.owner.token;
  const sale = await getSale(world, saleId, token);
  const item = sale.items[0]!;
  const qty = o.qty ?? item.qty;
  const refund = o.refundPaise ?? Math.round((item.netLinePaise * qty) / item.qty);
  return posCall(world, token, 'POST', `/sales/${saleId}/returns`, {
    idempotencyKey: o.key ?? idemKey(),
    reason: 'size',
    lines: [{ originalSaleItemId: item.id, qty }],
    refundTenders: [{ method: o.method ?? 'cash', amountPaise: refund }],
  });
}

export const dayClose = (world: PosWorld, countedCashPaise: number, o: { token?: string; date?: string } = {}) =>
  posCall(world, o.token ?? world.owner.token, 'POST', '/day/close', {
    countedCashPaise,
    ...(o.date && { date: o.date }),
  });

/** A GSTIN of `state` whose check character is right (the test fixtures' hand-typed ones are not). */
export function validGstin(state = '29', body = 'AAACC1206D1Z'): string {
  const first14 = `${state}${body.slice(0, 12)}`;
  return `${first14}${gstinCheckChar(first14)}`;
}
