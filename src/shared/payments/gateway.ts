/**
 * §15 — Payment gateway adapter interface. The codebase talks to whatever PSP via this
 * interface; only the adapter knows the wire format. When a real PG arrives, write an
 * implementation, register it in `getGateway()`, and the surrounding flows (capture,
 * refund disbursement, settlement reconciliation) stay untouched.
 */

export type CaptureInput = {
  paymentId: string;
  amountPaise: number;
  method: 'upi' | 'card' | 'cod' | 'wallet' | 'gift_card';
  idempotencyKey: string;
};

export type CaptureResult =
  | { status: 'succeeded'; gatewayRef: string; settledAt: Date }
  | { status: 'failed'; failureCode: string; failureMessage: string };

export type RefundInput = {
  disbursementId: string;
  /** Gateway ref of the source payment we're refunding against. */
  sourceGatewayRef: string;
  amountPaise: number;
  idempotencyKey: string;
};

export type RefundResult =
  | { status: 'succeeded'; gatewayRef: string; settledAt: Date }
  | { status: 'failed'; failureCode: string; failureMessage: string };

/**
 * Parsed line item from a settlement file. All adapters normalize to this shape;
 * the reconciler is unaware of CSV / JSON / XML / Excel.
 */
export type SettlementEntry = {
  gatewayRef: string;
  amountPaise: number;
  currency: string;
  txAt: Date;
  /** Raw extra fields (for forensic display); never relied upon for matching. */
  raw?: Record<string, unknown>;
};

export interface PaymentGateway {
  readonly name: string;
  capture(input: CaptureInput): Promise<CaptureResult>;
  refund(input: RefundInput): Promise<RefundResult>;
  /**
   * Parse a settlement file payload (UTF-8 string or Buffer) into normalized entries.
   * Throws on unparseable input — the admin upload route catches and returns 400.
   */
  parseSettlement(payload: string): SettlementEntry[];
}

// razorpay.ts only type-imports from this file, so the value import below is
// cycle-free at runtime.
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { isRazorpayActive, razorpayGateway } from './razorpay.js';

/**
 * Gateways by name. Razorpay is the only one `src/` knows. Tests register a deterministic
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
