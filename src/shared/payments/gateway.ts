/**
 * §15 — Payment gateway adapter interface. The codebase talks to whatever PSP via this
 * interface; only the adapter knows the wire format. Every money decision (create the
 * checkout order, verify a capture, refund, reconcile) goes through `getGateway()` — there is
 * no "is Razorpay on?" branch anywhere else, so what tests exercise is what production runs.
 */

/** A checkout order the customer pays against. */
export type GatewayOrder = { id: string; amountPaise: number; currency: string };

export type GatewayPaymentStatus = 'created' | 'authorized' | 'captured' | 'refunded' | 'failed';

/** One payment as the gateway itself reports it — the only source of captured-money truth. */
export type GatewayPayment = {
  id: string;
  /** The gateway order this payment was made against; null for a payment outside any order. */
  orderId: string | null;
  amountPaise: number;
  currency: string;
  status: GatewayPaymentStatus;
  /** Gateway fee including tax, and the tax part of it (paise). */
  feePaise: number;
  taxPaise: number;
  createdAt: Date;
  errorCode: string | null;
  errorDescription: string | null;
};

export type GatewayRefundStatus = 'pending' | 'processed' | 'failed';

export type GatewayRefund = {
  id: string;
  paymentId: string;
  amountPaise: number;
  status: GatewayRefundStatus;
  /** The key we stamped on it (`notes.disbursementId`) — how a lost response is recovered. */
  key: string | null;
  createdAt: Date;
};

export type RefundInput = {
  /** Our stable id for this refund attempt (a disbursement or an orphan id). */
  key: string;
  /** Gateway ref of the source payment we're refunding against (`pay_x` or `pay_x#n`). */
  sourceGatewayRef: string;
  amountPaise: number;
};

/**
 * What the gateway told us about a refund request. Three outcomes, because the difference
 * matters for money:
 *   accepted  — the gateway took it. `processed` is final; `pending` is in flight and settles
 *               (or bounces) later via its webhook.
 *   rejected  — a definitive refusal. Nothing moved; the leg can fail and be re-issued.
 *   transient — timeout / 5xx / rate limit. We do NOT know whether it was applied, so the leg
 *               must stay in flight and be re-driven with a lookup-before-send.
 */
export type RefundResult =
  | { status: 'accepted'; gatewayRef: string; gatewayStatus: 'pending' | 'processed'; acceptedAt: Date }
  | { status: 'rejected'; failureCode: string; failureMessage: string }
  | { status: 'transient'; failureMessage: string };

/**
 * Parsed line item from a settlement file. All adapters normalize to this shape;
 * the reconciler is unaware of CSV / JSON / XML / Excel.
 */
export type SettlementEntry = {
  /** The gateway's id for the line: a payment (`pay_…`), a refund (`rfnd_…`) or a dispute. */
  gatewayRef: string;
  /** Defaults to a payment. */
  kind?: 'payment' | 'refund' | 'chargeback';
  amountPaise: number;
  currency: string;
  feePaise?: number;
  taxPaise?: number;
  txAt: Date;
  /** Raw extra fields (for forensic display); never relied upon for matching. */
  raw?: Record<string, unknown>;
};

export interface PaymentGateway {
  readonly name: string;
  /** Publishable key handed to the client's Checkout. */
  publishableKey(): string;
  createOrder(input: {
    amountPaise: number;
    receipt: string;
    notes?: Record<string, string>;
  }): Promise<GatewayOrder>;
  fetchPayment(gatewayPaymentId: string): Promise<GatewayPayment | null>;
  fetchOrderPayments(gatewayOrderId: string): Promise<GatewayPayment[]>;
  refund(input: RefundInput): Promise<RefundResult>;
  /** The refund already issued for `key` against this payment, if the gateway has one. */
  findRefund(input: { sourceGatewayRef: string; key: string }): Promise<GatewayRefund | null>;
  fetchRefund(gatewayRefundId: string): Promise<GatewayRefund | null>;
  /**
   * Parse a settlement file payload (UTF-8 string or Buffer) into normalized entries.
   * Throws on unparseable input — the admin upload route catches and returns 400.
   */
  parseSettlement(payload: string): SettlementEntry[];
  /**
   * Everything the gateway itself reports for a window — captured payments, processed refunds and
   * disputes — as the same entries a file would carry. This is what the scheduled reconciliation
   * feeds to the reconciler, so an upload and the API are the same code path.
   */
  fetchSettlementEntries(window: { from: Date; to: Date }): Promise<SettlementEntry[]>;
}

// razorpay.ts only type-imports from this file, so the value import below is
// cycle-free at runtime.
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { isRazorpayActive, razorpayGateway } from './razorpay.js';

/**
 * Gateways by name. Razorpay is the only one `src/` knows. Tests register a scriptable
 * stand-in (test/support/test-gateway.ts) from their setup file, so no mock gateway ships in
 * the runtime app and none can be selected by configuration.
 */
const registry = new Map<string, PaymentGateway>([[razorpayGateway.name, razorpayGateway]]);

/** Test setup only. */
export function registerGateway(gateway: PaymentGateway): void {
  registry.set(gateway.name, gateway);
}

/**
 * The active gateway: Razorpay whenever its keys are configured, otherwise whatever a test
 * registered. With neither, fail loudly (503) instead of inventing one.
 */
export function getGateway(name?: string): PaymentGateway {
  const resolved =
    name !== undefined
      ? registry.get(name)
      : isRazorpayActive()
        ? razorpayGateway
        : [...registry.values()].find((g) => g !== razorpayGateway);
  if (!resolved) {
    if (name) throw AppError.validation(`Unknown payment gateway '${name}'`);
    throw new AppError(503, ErrorCode.PaymentFailed, 'No payment gateway is configured');
  }
  return resolved;
}
