/**
 * Razorpay adapter — plain REST (no SDK dependency). Active only when the key
 * pair is set in env; every helper throws/short-circuits cleanly when inactive
 * so dev/test environments keep the mock gateway and stay network-free.
 *
 * Flow (two-phase checkout):
 *   1. Placement creates a Razorpay Order for the charged amount (createRazorpayOrder)
 *      and stamps its id on the pending payments row(s) (`gateway_order_id`).
 *   2. The app runs Razorpay Checkout with that order id + our key id.
 *   3. Capture lands via BOTH legs, idempotently:
 *      - client → POST /consumer/checkout/verify-payment (HMAC-signed triplet)
 *      - Razorpay → POST /webhooks/razorpay (payment.captured, HMAC over raw body)
 *
 * Refunds: real API call against the captured payment id. The registered
 * PaymentGateway adapter routes refunds here when active.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '@/config/env.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import type {
  GatewayOrder,
  GatewayPayment,
  GatewayPaymentStatus,
  GatewayRefund,
  GatewayRefundStatus,
  PaymentGateway,
  RefundInput,
  RefundResult,
  SettlementEntry,
} from './gateway.js';

const API_BASE = 'https://api.razorpay.com/v1';
/** Every gateway call is bounded: a hung socket must never hold a worker or a request open. */
const REQUEST_TIMEOUT_MS = 15_000;

export function isRazorpayActive(): boolean {
  return Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);
}

/** Publishable key id — safe to hand to the app for Checkout. */
export function razorpayKeyId(): string {
  return env.RAZORPAY_KEY_ID ?? '';
}

function authHeader(): string {
  return `Basic ${Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64')}`;
}

/** The gateway refused the request outright (4xx) — nothing was applied. */
export class RazorpayRejection extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** We cannot tell whether the request was applied (timeout, network, 5xx, 429, 409-in-flight). */
export class RazorpayIndeterminate extends Error {}

async function rzp<T>(
  path: string,
  opts: { body?: Record<string, unknown>; headers?: Record<string, string> } = {},
): Promise<T> {
  if (!isRazorpayActive()) {
    throw new AppError(503, ErrorCode.InternalError, 'Payment gateway is not configured');
  }
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method: opts.body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: authHeader(),
        'content-type': 'application/json',
        ...(opts.headers ?? {}),
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
  } catch (err) {
    throw new RazorpayIndeterminate(`Razorpay unreachable: ${(err as Error).message}`);
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const e = (json as { error?: { code?: string; description?: string } }).error;
    const desc = e?.description ?? `Razorpay ${res.status}`;
    if (res.status >= 500 || res.status === 429 || res.status === 409 || res.status === 408) {
      throw new RazorpayIndeterminate(`Razorpay: ${desc}`);
    }
    throw new RazorpayRejection(e?.code ?? 'BAD_REQUEST_ERROR', `Razorpay: ${desc}`);
  }
  return json as T;
}

/** Callers outside the refund path want one error type: a 502 the global handler renders. */
async function rzpOrThrow<T>(path: string, body?: Record<string, unknown>): Promise<T> {
  try {
    return await rzp<T>(path, body === undefined ? {} : { body });
  } catch (err) {
    if (err instanceof RazorpayRejection || err instanceof RazorpayIndeterminate) {
      throw new AppError(502, ErrorCode.PaymentFailed, err.message);
    }
    throw err;
  }
}

type RzpPayment = {
  id: string;
  order_id?: string | null;
  amount: number;
  currency: string;
  status: string;
  fee?: number | null;
  tax?: number | null;
  created_at: number;
  error_code?: string | null;
  error_description?: string | null;
};

type RzpRefund = {
  id: string;
  payment_id: string;
  amount: number;
  status: string;
  notes?: Record<string, unknown> | unknown[] | null;
  created_at: number;
};

type RzpDispute = {
  id: string;
  payment_id: string;
  amount: number;
  currency?: string;
  status: string;
  phase?: string | null;
  created_at: number;
};

/** Page through a Razorpay collection (`count` ≤ 100, `skip`) until a short page. */
async function pageAll<T>(path: string): Promise<T[]> {
  const out: T[] = [];
  const sep = path.includes('?') ? '&' : '?';
  for (let page = 0; page < 500; page += 1) {
    const r = await rzp<{ items?: T[] }>(`${path}${sep}count=100&skip=${page * 100}`);
    const items = r.items ?? [];
    out.push(...items);
    if (items.length < 100) return out;
  }
  throw new RazorpayIndeterminate('Razorpay collection exceeds 50,000 rows for one window');
}

const PAYMENT_STATUSES = new Set<string>(['created', 'authorized', 'captured', 'refunded', 'failed']);

/** Map Razorpay's payment entity (API response or webhook payload — same shape) to ours. */
export function toGatewayPayment(p: RzpPayment): GatewayPayment {
  return {
    id: p.id,
    orderId: p.order_id ?? null,
    amountPaise: p.amount,
    currency: p.currency,
    // An unrecognised status is never treated as captured.
    status: (PAYMENT_STATUSES.has(p.status) ? p.status : 'failed') as GatewayPaymentStatus,
    feePaise: p.fee ?? 0,
    taxPaise: p.tax ?? 0,
    createdAt: p.created_at ? new Date(p.created_at * 1000) : new Date(),
    errorCode: p.error_code ?? null,
    errorDescription: p.error_description ?? null,
  };
}

function toGatewayRefund(r: RzpRefund): GatewayRefund {
  const notes = r.notes && !Array.isArray(r.notes) ? r.notes : {};
  const key = notes['disbursementId'];
  return {
    id: r.id,
    paymentId: r.payment_id,
    amountPaise: r.amount,
    status: (['pending', 'processed', 'failed'].includes(r.status) ? r.status : 'pending') as GatewayRefundStatus,
    key: typeof key === 'string' ? key : null,
    createdAt: new Date(r.created_at * 1000),
  };
}

/** Group-child refs carry a '#n' allocation suffix — the real payment id precedes it. */
export function basePaymentRef(gatewayRef: string): string {
  return gatewayRef.split('#')[0]!;
}

export type RazorpayOrder = { id: string; amount: number; currency: string; status: string };

/** Create a Razorpay Order (amount in paise) for the app's Checkout to pay against. */
export async function createRazorpayOrder(input: {
  amountPaise: number;
  receipt: string;
  notes?: Record<string, string>;
}): Promise<RazorpayOrder> {
  return rzpOrThrow<RazorpayOrder>('/orders', {
    amount: input.amountPaise,
    currency: 'INR',
    receipt: input.receipt.slice(0, 40), // razorpay cap
    ...(input.notes ? { notes: input.notes } : {}),
  });
}

function safeEqualHex(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

/**
 * Checkout success proof: HMAC-SHA256(`${orderId}|${paymentId}`, key_secret)
 * must equal the signature Razorpay handed the client.
 */
export function verifyCheckoutSignature(input: {
  razorpayOrderId: string;
  razorpayPaymentId: string;
  signature: string;
}): boolean {
  if (!env.RAZORPAY_KEY_SECRET) return false;
  const expected = createHmac('sha256', env.RAZORPAY_KEY_SECRET)
    .update(`${input.razorpayOrderId}|${input.razorpayPaymentId}`)
    .digest('hex');
  return safeEqualHex(expected, input.signature);
}

/**
 * Webhook proof: HMAC-SHA256(raw body, webhook_secret) === X-Razorpay-Signature.
 *
 * Fails CLOSED in every environment. This endpoint is what marks an order paid, so with no
 * secret configured it would be an open "mark any order paid" API (a gateway order id is
 * all an attacker needs). It used to skip verification outside production; the skip is
 * gone. Tests configure a secret and sign their requests (test/helpers/money-kit.ts
 * `signedWebhook`), and production refuses to boot without one.
 */
export function verifyWebhookSignature(rawBody: Buffer | string, signature: string): boolean {
  if (!env.RAZORPAY_WEBHOOK_SECRET) {
    console.error('[razorpay] RAZORPAY_WEBHOOK_SECRET unset — rejecting webhook');
    return false;
  }
  const expected = createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest('hex');
  return safeEqualHex(expected, signature);
}

/** True when a stored gatewayRef is a real Razorpay payment id (refundable via API). */
export function isRazorpayPaymentRef(gatewayRef: string | null | undefined): boolean {
  return Boolean(gatewayRef && gatewayRef.startsWith('pay_'));
}

/**
 * True when the ref came from cash collected at the door or the counter
 * (`settleCodPaymentOnDelivery` synthesizes these). There is no gateway payment to
 * reverse, so refunding one means physically handing cash back.
 */
export function isCodPaymentRef(gatewayRef: string | null | undefined): boolean {
  return Boolean(gatewayRef && (gatewayRef.startsWith('COD-') || gatewayRef.startsWith('COUNTER-')));
}

/**
 * Razorpay wants 10+ chars of [A-Za-z0-9_-]. Our keys are `<prefix>_<hex>` ids; pad short ones
 * deterministically so the same key always maps to the same header value.
 */
function idempotencyHeader(key: string): string {
  const clean = key.replace(/[^A-Za-z0-9_-]/g, '-');
  return clean.length >= 10 ? clean : clean.padEnd(10, '0');
}

/** PaymentGateway adapter over the Razorpay REST API. */
export class RazorpayGateway implements PaymentGateway {
  readonly name = 'razorpay';

  publishableKey(): string {
    return razorpayKeyId();
  }

  async createOrder(input: {
    amountPaise: number;
    receipt: string;
    notes?: Record<string, string>;
  }): Promise<GatewayOrder> {
    const o = await createRazorpayOrder(input);
    return { id: o.id, amountPaise: o.amount, currency: o.currency };
  }

  async fetchPayment(gatewayPaymentId: string): Promise<GatewayPayment | null> {
    try {
      return toGatewayPayment(await rzp<RzpPayment>(`/payments/${encodeURIComponent(gatewayPaymentId)}`));
    } catch (err) {
      if (err instanceof RazorpayRejection && err.code === 'BAD_REQUEST_ERROR' && /not exist|not found/i.test(err.message)) {
        return null;
      }
      throw this.asAppError(err);
    }
  }

  async fetchOrderPayments(gatewayOrderId: string): Promise<GatewayPayment[]> {
    try {
      const r = await rzp<{ items?: RzpPayment[] }>(`/orders/${encodeURIComponent(gatewayOrderId)}/payments`);
      return (r.items ?? []).map(toGatewayPayment);
    } catch (err) {
      throw this.asAppError(err);
    }
  }

  /**
   * Refund against a captured payment. `X-Refund-Idempotency` makes a replay with the same key
   * create the refund once; the caller still does a `findRefund` first, because a key only
   * protects a replay inside Razorpay's window and a lost response must be recoverable.
   */
  async refund(input: RefundInput): Promise<RefundResult> {
    try {
      const r = await rzp<RzpRefund>(`/payments/${encodeURIComponent(basePaymentRef(input.sourceGatewayRef))}/refund`, {
        body: { amount: input.amountPaise, notes: { disbursementId: input.key } },
        headers: { 'X-Refund-Idempotency': idempotencyHeader(input.key) },
      });
      if (r.status === 'failed') {
        return { status: 'rejected', failureCode: 'refund_failed', failureMessage: 'Razorpay created the refund as failed' };
      }
      return {
        status: 'accepted',
        gatewayRef: r.id,
        gatewayStatus: r.status === 'processed' ? 'processed' : 'pending',
        acceptedAt: new Date(),
      };
    } catch (err) {
      if (err instanceof RazorpayRejection) {
        return { status: 'rejected', failureCode: err.code.toLowerCase(), failureMessage: err.message };
      }
      return { status: 'transient', failureMessage: (err as Error).message };
    }
  }

  async findRefund(input: { sourceGatewayRef: string; key: string }): Promise<GatewayRefund | null> {
    try {
      // 100 is the API maximum; a single payment is never refunded that many times.
      const r = await rzp<{ items?: RzpRefund[] }>(
        `/payments/${encodeURIComponent(basePaymentRef(input.sourceGatewayRef))}/refunds?count=100`,
      );
      const hit = (r.items ?? []).map(toGatewayRefund).find((x) => x.key === input.key);
      return hit ?? null;
    } catch (err) {
      throw this.asAppError(err);
    }
  }

  async fetchRefund(gatewayRefundId: string): Promise<GatewayRefund | null> {
    try {
      return toGatewayRefund(await rzp<RzpRefund>(`/refunds/${encodeURIComponent(gatewayRefundId)}`));
    } catch (err) {
      if (err instanceof RazorpayRejection && /not exist|not found/i.test(err.message)) return null;
      throw this.asAppError(err);
    }
  }

  private asAppError(err: unknown): unknown {
    if (err instanceof RazorpayRejection || err instanceof RazorpayIndeterminate) {
      return new AppError(502, ErrorCode.PaymentFailed, err.message);
    }
    return err;
  }

  async fetchSettlementEntries(window: { from: Date; to: Date }): Promise<SettlementEntry[]> {
    const from = Math.floor(window.from.getTime() / 1000);
    const to = Math.floor(window.to.getTime() / 1000) - 1; // Razorpay's `to` is inclusive
    try {
      const entries: SettlementEntry[] = [];

      for (const p of await pageAll<RzpPayment>(`/payments?from=${from}&to=${to}`)) {
        // `refunded` is a payment that WAS captured; it is still a line on the day it was taken.
        if (p.status !== 'captured' && p.status !== 'refunded') continue;
        entries.push({
          gatewayRef: p.id,
          kind: 'payment',
          amountPaise: p.amount,
          currency: p.currency,
          feePaise: p.fee ?? 0,
          taxPaise: p.tax ?? 0,
          txAt: new Date(p.created_at * 1000),
        });
      }

      for (const r of await pageAll<RzpRefund & { currency?: string }>(`/refunds?from=${from}&to=${to}`)) {
        if (r.status !== 'processed') continue; // pending money has not moved; failed never will
        entries.push({
          gatewayRef: r.id,
          kind: 'refund',
          amountPaise: r.amount,
          currency: r.currency ?? 'INR',
          txAt: new Date(r.created_at * 1000),
          raw: { paymentId: r.payment_id },
        });
      }

      for (const d of await pageAll<RzpDispute>('/disputes')) {
        if (d.created_at < from || d.created_at > to) continue;
        entries.push({
          gatewayRef: d.id,
          kind: 'chargeback',
          amountPaise: d.amount,
          currency: d.currency ?? 'INR',
          txAt: new Date(d.created_at * 1000),
          raw: { paymentId: d.payment_id, status: d.status, phase: d.phase ?? null },
        });
      }
      return entries;
    } catch (err) {
      throw this.asAppError(err);
    }
  }

  parseSettlement(payload: string): SettlementEntry[] {
    // Same simple CSV contract as the mock (gateway_ref,amount_paise,tx_at[,currency]);
    // map Razorpay's settlement report to this shape when exporting.
    const lines = payload.trim().split(/\r?\n/);
    if (lines.length === 0) return [];
    const header = lines[0]!.toLowerCase().split(',').map((s) => s.trim());
    const idxRef = header.indexOf('gateway_ref');
    const idxAmt = header.indexOf('amount_paise');
    const idxAt = header.indexOf('tx_at');
    const idxCur = header.indexOf('currency');
    if (idxRef === -1 || idxAmt === -1 || idxAt === -1) {
      throw new Error('CSV requires header columns: gateway_ref, amount_paise, tx_at');
    }
    const entries: SettlementEntry[] = [];
    for (let i = 1; i < lines.length; i += 1) {
      const raw = lines[i]!.trim();
      if (!raw) continue;
      const cols = raw.split(',').map((s) => s.trim());
      const ref = cols[idxRef];
      const amt = Number(cols[idxAmt]);
      const at = new Date(cols[idxAt]!);
      if (!ref || !Number.isFinite(amt) || Number.isNaN(at.getTime())) {
        throw new Error(`CSV row ${i + 1} is malformed`);
      }
      entries.push({
        gatewayRef: ref,
        amountPaise: amt,
        currency: idxCur >= 0 && cols[idxCur] ? cols[idxCur]! : 'INR',
        txAt: at,
      });
    }
    return entries;
  }
}

export const razorpayGateway = new RazorpayGateway();
