/**
 * Money test kit: the shared scaffolding for every finance test (settlement, refunds,
 * invoicing, POS, wallet). It drives the REAL code paths: consumer checkout, retailer
 * order actions, the gateway-capture settler, the lifecycle sweeps. It never reaches for
 * a simulation endpoint or a QA backdoor (both are gone from the app).
 *
 *   createMoneyWorld(app)       admin + store(+owner, bank account) + consumer + variant
 *   placeOrder(world, opts)     consumer checkout; UPI orders are captured like Razorpay would
 *   driveToDelivered(world, id) accept → pack → handover → depart → mark-delivered (real OTP)
 *   drainJobs()                 run the outbox worker until idle (invoices, loyalty, ...)
 *   closeOrder(world, id)       age the delivery past the return window and run the sweep
 *   raceAll / expectSingleWinner  fire N identical calls at once and assert on the outcome
 *   freezeClock / unfreezeClock   pin `new Date()` (DB `now()` is NOT affected)
 */
import { createHmac } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { expect, vi } from 'vitest';
import type { buildApp } from '@/app.js';
import { db } from '@/db/client.js';
import {
  addresses,
  adminAccounts,
  bankAccounts,
  categories,
  consumers,
  moneyJobs,
  orders,
  orderTransitions,
  payments,
  productListings,
  retailerAccounts,
  retailerStores,
  variantGroups,
  variants,
} from '@/db/schema/index.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { registerMoneyJobHandlers } from '@/shared/jobs/handlers.js';
import { runDueJobs } from '@/shared/jobs/outbox.js';
import { testGateway } from '../support/test-gateway.js';
import type { GatewayPayment } from '@/shared/payments/gateway.js';
import { sweepAutoCloseDelivered } from '@/shared/orders/lifecycle-sweeps.js';
import { settleGatewayCapture } from '@/shared/payments/settle-gateway.js';

type App = ReturnType<typeof buildApp>;
type InjectRes = { statusCode: number; body: string };

export const auth = (token: string) => ({ authorization: `Bearer ${token}` });

/** Move a store's sales and payouts `days` into the past, so a test can close a finished month. */
export async function backdateStore(storeId: string, days: number): Promise<void> {
  const by = sql`make_interval(days => ${days})`;
  await db.execute(sql`UPDATE orders SET closed_at = closed_at - ${by}, delivered_at = delivered_at - ${by} WHERE store_id = ${storeId}`);
  await db.execute(sql`UPDATE payouts SET cycle_start = cycle_start - ${by}, cycle_end = cycle_end - ${by},
    created_at = created_at - ${by}, completed_at = completed_at - ${by} WHERE store_id = ${storeId}`);
}
export const body = (res: InjectRes) => JSON.parse(res.body) as { data?: any; error?: any };
export const data = (res: InjectRes) => body(res).data;

let phoneSeq = Math.floor(Math.random() * 80_000_000);
/** A phone number no other fixture has used (retailer_accounts_phone_idx is unique). */
export function uniquePhone(): string {
  phoneSeq += 1;
  return `+91${9_100_000_000 + phoneSeq}`;
}

export type MoneyWorld = {
  app: App;
  adminId: string;
  adminToken: string;
  storeId: string;
  retailerId: string;
  retailerToken: string;
  bankAccountId: string;
  consumerId: string;
  consumerToken: string;
  addressId: string;
  variantId: string;
  listingId: string;
  pricePaise: number;
};

export async function createMoneyWorld(
  app: App,
  opts: { pricePaise?: number; stock?: number; platformFeeBp?: number; posBilling?: boolean } = {},
): Promise<MoneyWorld> {
  const pricePaise = opts.pricePaise ?? 50_000;

  const adminId = newId(IdPrefix.Admin);
  await db.insert(adminAccounts).values({
    id: adminId,
    email: `admin+${adminId}@test.local`,
    passwordHash: 'x'.repeat(20),
    subRole: 'super_admin',
  });

  const storeId = newId(IdPrefix.Store);
  await db.insert(retailerStores).values({
    verifiedAt: new Date(),
    id: storeId,
    legalEntityId: `LE_${storeId}`,
    legalName: 'Money Kit Store',
    gstin: '27AAFCK1234M1Z5',
    address: '1 Test Rd, Mumbai, MH',
    stateCode: '27',
    lat: 19.06,
    lng: 72.83,
    status: 'active',
    platformFeeBp: opts.platformFeeBp ?? 200,
    posBillingEnabled: opts.posBilling ?? false,
  });
  const retailerId = newId(IdPrefix.Retailer);
  await db.insert(retailerAccounts).values({
    id: retailerId,
    storeId,
    email: `owner+${retailerId}@test.local`,
    passwordHash: 'x'.repeat(20),
    legalName: 'Kit Owner',
    phone: uniquePhone(),
    subRole: 'owner',
    status: 'active',
  });
  const bankAccountId = newId('bnk');
  await db.insert(bankAccounts).values({
    id: bankAccountId,
    storeId,
    accountNumber: '000123456789',
    ifsc: 'HDFC0000001',
    legalName: 'Money Kit Store',
    isDefault: true,
    verifiedAt: new Date(),
  });

  const consumerId = newId(IdPrefix.Consumer);
  await db.insert(consumers).values({
    id: consumerId,
    phone: uniquePhone(),
    name: 'Kit Consumer',
    email: `c+${consumerId}@test.local`,
    status: 'active',
  });
  const addressId = newId(IdPrefix.Address);
  await db.insert(addresses).values({
    id: addressId,
    consumerId,
    label: 'home',
    line1: '2 Consumer Lane',
    city: 'Mumbai',
    pincode: '400001',
    stateCode: '27',
    lat: 19.06,
    lng: 72.83,
    isDefault: true,
  });

  const categoryId = newId(IdPrefix.Category);
  await db.insert(categories).values({
    id: categoryId,
    slug: `kit-cat-${categoryId.slice(-8)}`,
    label: 'Kit Category',
    gender: 'unisex',
  });
  const listingId = newId(IdPrefix.Listing);
  await db.insert(productListings).values({
    id: listingId,
    storeId,
    categoryId,
    name: 'Kit Tee',
    gender: 'unisex',
    listingPolicy: 'return',
    status: 'active',
    variantMode: 'single',
  });
  const groupId = newId(IdPrefix.VariantGroup);
  await db.insert(variantGroups).values({
    id: groupId,
    listingId,
    storeId,
    name: 'Default',
    isDefault: true,
  });
  const variantId = newId(IdPrefix.Variant);
  await db.insert(variants).values({
    id: variantId,
    listingId,
    storeId,
    groupId,
    attributes: {},
    attributesLabel: 'One size',
    stock: opts.stock ?? 1000,
    pricePaise,
  });

  return {
    app,
    adminId,
    adminToken: signAccessToken({ sub: adminId, kind: 'admin', subRole: 'super_admin' }),
    storeId,
    retailerId,
    retailerToken: signAccessToken({ sub: retailerId, kind: 'retailer', subRole: 'owner' }),
    bankAccountId,
    consumerId,
    consumerToken: signAccessToken({ sub: consumerId, kind: 'consumer' }),
    addressId,
    variantId,
    listingId,
    pricePaise,
  };
}

export async function orderRow(id: string) {
  const row = await db.query.orders.findFirst({ where: eq(orders.id, id) });
  if (!row) throw new Error(`order ${id} not found`);
  return row;
}

/**
 * The customer pays the pending gateway checkout: the stand-in gateway records a capture for the
 * gateway order, and it is settled through the same entry point the webhook and the verify
 * endpoint use. Returns the gateway's payment so a test can replay it.
 */
export async function captureGatewayPayment(orderId: string): Promise<GatewayPayment | null> {
  const rows = await db.query.payments.findMany({ where: eq(payments.orderId, orderId) });
  const row = rows.find((p) => p.status === 'pending');
  if (!row) return null;
  if (!row.gatewayOrderId) throw new Error(`payment ${row.id} has no gateway order — placement did not mint one`);
  const payment = testGateway.capture({ gatewayOrderId: row.gatewayOrderId });
  await settleGatewayCapture(db, { gatewayOrderId: row.gatewayOrderId, payment });
  return payment;
}

export type PlaceOptions = {
  deliveryMethod?: 'express' | 'standard' | 'try_and_buy';
  paymentMethod?: 'upi' | 'cod';
  qty?: number;
  applyWallet?: boolean;
  /** Withhold the capture: a UPI order stays 'pending', as with Razorpay before its callback. */
  awaitingPayment?: boolean;
};

export async function placeOrder(world: MoneyWorld, opts: PlaceOptions = {}) {
  const paymentMethod = opts.paymentMethod ?? 'upi';
  const res = await world.app.inject({
    method: 'POST',
    url: '/api/v1/consumer/checkout',
    headers: auth(world.consumerToken),
    payload: {
      storeId: world.storeId,
      items: [{ variantId: world.variantId, qty: opts.qty ?? 1 }],
      deliveryMethod: opts.deliveryMethod ?? 'standard',
      paymentMethod,
      addressId: world.addressId,
      ...(opts.applyWallet !== undefined ? { applyWallet: opts.applyWallet } : {}),
    },
  });
  expect(res.statusCode, res.body).toBe(200);
  const placed = data(res) as { orderId: string; status: string };
  // A card/UPI order is born pending, like Razorpay before its capture; the customer's payment
  // arrives through the verify/webhook path unless the test withholds it.
  if (paymentMethod === 'upi' && !opts.awaitingPayment) await captureGatewayPayment(placed.orderId);
  return { orderId: placed.orderId, order: await orderRow(placed.orderId) };
}

export const retailerPost = (world: MoneyWorld, orderId: string, action: string, payload: unknown = {}) =>
  world.app.inject({
    method: 'POST',
    url: `/api/v1/retailer/orders/${orderId}/${action}`,
    headers: auth(world.retailerToken),
    payload: payload as object,
  });

/**
 * Run the money outbox until nothing is due, exactly what the worker does in production every
 * few seconds. Post-delivery work (tax invoice, commission invoice, loyalty) is queued in the
 * delivery transaction and executed here.
 */
/**
 * The test database outlives a test, so jobs an earlier test queued and never drained would run in
 * THIS test's drain and spend its scripted gateway outcomes. A test that asserts on what reached the
 * gateway starts from an empty backlog.
 */
export async function retireOutboxBacklog() {
  await db
    .update(moneyJobs)
    .set({ status: 'succeeded', completedAt: new Date() })
    .where(inArray(moneyJobs.status, ['pending', 'running']));
}

export async function drainJobs(maxTicks = 20) {
  // Registered here, not in the global test setup: that would load the real outbox before a test
  // file's own `vi.mock`s (the outbox unit tests mock the admin notifier) could apply.
  registerMoneyJobHandlers();
  const total = { claimed: 0, succeeded: 0, retried: 0, dead: 0 };
  for (let i = 0; i < maxTicks; i += 1) {
    const r = await runDueJobs({ limit: 100 });
    total.claimed += r.claimed;
    total.succeeded += r.succeeded;
    total.retried += r.retried;
    total.dead += r.dead;
    if (r.claimed === 0) break;
  }
  return total;
}

/**
 * Walk an order through the store-delivered path with the REAL delivery OTP (read from the
 * order row, never a magic value). COD settles inside the delivery transition itself. The
 * post-delivery outbox jobs are drained afterwards (pass `drain: false` to inspect them queued).
 */
export async function driveToDelivered(
  world: MoneyWorld,
  orderId: string,
  opts: { drain?: boolean } = {},
) {
  const step = async (action: string, payload?: unknown) => {
    const res = await retailerPost(world, orderId, action, payload);
    expect(res.statusCode, `${action}: ${res.body}`).toBe(200);
  };
  if ((await orderRow(orderId)).status === 'routing') await step('accept');
  await step('pack');
  await step('handover', { agentName: 'Kit Agent', agentPhone: '+911111111112' });
  await step('depart');
  const otp = (await orderRow(orderId)).deliveryOtp;
  expect(otp, 'order has no delivery OTP').toBeTruthy();
  const res = await retailerPost(world, orderId, 'mark-delivered', { otp });
  expect(res.statusCode, res.body).toBe(200);
  if (opts.drain ?? true) await drainJobs();
  return orderRow(orderId);
}

/**
 * Make a delivered order look `daysAgo` old (order row AND its transition audit) and run the
 * auto-close sweep, exactly what happens in production once the return window has passed.
 */
export async function closeOrder(orderId: string, daysAgo = 10) {
  const at = new Date(Date.now() - daysAgo * 86_400_000);
  await db.update(orders).set({ deliveredAt: at }).where(eq(orders.id, orderId));
  await db
    .update(orderTransitions)
    .set({ at })
    .where(eq(orderTransitions.orderId, orderId));
  await sweepAutoCloseDelivered(db);
  const row = await orderRow(orderId);
  expect(row.status).toBe('closed');
  return row;
}

/** Place → capture → deliver → close in one call: an order whose money is payable. */
export async function makeClosedOrder(world: MoneyWorld, opts: PlaceOptions = {}) {
  const { orderId } = await placeOrder(world, opts);
  await driveToDelivered(world, orderId);
  return closeOrder(orderId);
}

/** Fire `n` copies of `fn` concurrently; never throws, so assertions see every outcome. */
export async function raceAll<T>(n: number, fn: (i: number) => Promise<T>) {
  const settled = await Promise.allSettled(Array.from({ length: n }, (_, i) => fn(i)));
  return {
    results: settled,
    fulfilled: settled.filter((s): s is PromiseFulfilledResult<Awaited<T>> => s.status === 'fulfilled').map((s) => s.value),
    rejected: settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected').map((s) => s.reason as unknown),
  };
}

/** Assert exactly one of the raced HTTP calls won (2xx) and every other lost cleanly (4xx). */
export function expectSingleWinner(responses: InjectRes[]) {
  const wins = responses.filter((r) => r.statusCode >= 200 && r.statusCode < 300);
  const losses = responses.filter((r) => r.statusCode >= 400 && r.statusCode < 500);
  expect(wins, `statuses: ${responses.map((r) => r.statusCode).join(',')}`).toHaveLength(1);
  expect(losses).toHaveLength(responses.length - 1);
}

/** Pin JS `new Date()` (DB `now()` keeps real time, so set DB-side timestamps explicitly). */
export function freezeClock(at: Date | string) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(at));
}
export function unfreezeClock() {
  vi.useRealTimers();
}

/** A correctly signed Razorpay webhook request, as the gateway would send it. */
export function signedWebhook(body: object, secret = process.env.RAZORPAY_WEBHOOK_SECRET ?? '') {
  const raw = JSON.stringify(body);
  return {
    headers: {
      'content-type': 'application/json',
      'x-razorpay-signature': createHmac('sha256', secret).update(raw).digest('hex'),
    },
    payload: raw,
  };
}
