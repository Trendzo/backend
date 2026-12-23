/**
 * Scriptable stand-in for a payment gateway, registered by test/setup.ts. It lives under `test/`
 * on purpose: the runtime app ships no mock gateway, so no configuration can select one.
 *
 * It behaves like Razorpay where it matters for money: a created order has no payment until one
 * is captured, a refund can be accepted, rejected or time out AFTER being applied (the dangerous
 * case), and a lost response is recoverable through `findRefund`. Every test starts from
 * `testGateway.reset()` (setup does it), so a script never leaks into the next test.
 *
 *   testGateway.script.refund = ['transient_after_accept', 'accept']   // consumed one per call
 *   testGateway.capture({ gatewayOrderId, amountPaise })               // a customer paid
 */
import { randomBytes } from 'node:crypto';
import type {
  GatewayOrder,
  GatewayPayment,
  GatewayRefund,
  PaymentGateway,
  RefundInput,
  RefundResult,
  SettlementEntry,
} from '../../src/shared/payments/gateway.js';

export type RefundScript =
  /** Accepted and final. The default. */
  | 'accept'
  /** Accepted but still in flight (Razorpay `pending`). */
  | 'accept_pending'
  /** Definitively refused — nothing applied. */
  | 'reject'
  /** Timeout / 5xx before the gateway did anything. */
  | 'transient'
  /** The gateway APPLIED the refund and the response was lost. A retry must not send it again. */
  | 'transient_after_accept';

export class TestGateway implements PaymentGateway {
  readonly name = 'mock';

  /**
   * Gateway ids are globally unique in real life, and the test database outlives a test file, so
   * a counter that restarts at 1 in every file would collide with rows an earlier file left behind.
   */
  private readonly run = randomBytes(4).toString('hex');

  private orderSeq = 0;
  private paymentSeq = 0;
  private refundSeq = 0;
  readonly orders = new Map<string, GatewayOrder>();
  readonly payments = new Map<string, GatewayPayment>();
  readonly refunds = new Map<string, GatewayRefund>();
  /** Every refund request that reached the gateway, in order — what a test asserts "sent once" on. */
  refundRequests: RefundInput[] = [];
  script: { refund: RefundScript[]; fetchOrderPayments: Array<'ok' | 'error'> } = {
    refund: [],
    fetchOrderPayments: [],
  };

  reset(): void {
    this.orders.clear();
    this.payments.clear();
    this.refunds.clear();
    this.refundRequests = [];
    this.chargebacks = [];
    this.script = { refund: [], fetchOrderPayments: [] };
  }

  publishableKey(): string {
    return 'rzp_test_stub';
  }

  async createOrder(input: { amountPaise: number; receipt: string }): Promise<GatewayOrder> {
    this.orderSeq += 1;
    const order = { id: `order_stub_${this.run}_${this.orderSeq}`, amountPaise: input.amountPaise, currency: 'INR' };
    this.orders.set(order.id, order);
    return order;
  }

  /** A customer paid `gatewayOrderId`. Defaults to the full order amount, captured, in INR. */
  capture(input: {
    gatewayOrderId: string;
    amountPaise?: number;
    currency?: string;
    status?: GatewayPayment['status'];
    id?: string;
  }): GatewayPayment {
    this.paymentSeq += 1;
    const order = this.orders.get(input.gatewayOrderId);
    const payment: GatewayPayment = {
      id: input.id ?? `pay_stub_${this.run}_${this.paymentSeq}`,
      orderId: input.gatewayOrderId,
      amountPaise: input.amountPaise ?? order?.amountPaise ?? 0,
      currency: input.currency ?? 'INR',
      status: input.status ?? 'captured',
      feePaise: 0,
      taxPaise: 0,
      createdAt: new Date(),
      errorCode: null,
      errorDescription: null,
    };
    this.payments.set(payment.id, payment);
    return payment;
  }

  async fetchPayment(id: string): Promise<GatewayPayment | null> {
    return this.payments.get(id) ?? null;
  }

  async fetchOrderPayments(gatewayOrderId: string): Promise<GatewayPayment[]> {
    if (this.script.fetchOrderPayments.shift() === 'error') {
      throw new Error('gateway unreachable');
    }
    return [...this.payments.values()].filter((p) => p.orderId === gatewayOrderId);
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    this.refundRequests.push(input);
    const step = this.script.refund.shift() ?? 'accept';
    if (step === 'reject') {
      return { status: 'rejected', failureCode: 'bad_request_error', failureMessage: 'stub: refund rejected' };
    }
    if (step === 'transient') return { status: 'transient', failureMessage: 'stub: gateway timeout' };

    this.refundSeq += 1;
    const refund: GatewayRefund = {
      id: `rfnd_stub_${this.run}_${this.refundSeq}`,
      paymentId: input.sourceGatewayRef.split('#')[0]!,
      amountPaise: input.amountPaise,
      status: step === 'accept_pending' ? 'pending' : 'processed',
      key: input.key,
      createdAt: new Date(),
    };
    this.refunds.set(refund.id, refund);
    if (step === 'transient_after_accept') {
      return { status: 'transient', failureMessage: 'stub: response lost after the refund was applied' };
    }
    return {
      status: 'accepted',
      gatewayRef: refund.id,
      gatewayStatus: refund.status === 'processed' ? 'processed' : 'pending',
      acceptedAt: new Date(),
    };
  }

  async findRefund(input: { sourceGatewayRef: string; key: string }): Promise<GatewayRefund | null> {
    const paymentId = input.sourceGatewayRef.split('#')[0]!;
    return [...this.refunds.values()].find((r) => r.paymentId === paymentId && r.key === input.key) ?? null;
  }

  async fetchRefund(id: string): Promise<GatewayRefund | null> {
    return this.refunds.get(id) ?? null;
  }

  /** Disputes a test has raised; `fetchSettlementEntries` reports them as chargebacks. */
  chargebacks: Array<{ id: string; paymentId: string; amountPaise: number; createdAt: Date }> = [];

  async fetchSettlementEntries(window: { from: Date; to: Date }): Promise<SettlementEntry[]> {
    const within = (d: Date) => d >= window.from && d < window.to;
    return [
      ...[...this.payments.values()]
        .filter((p) => (p.status === 'captured' || p.status === 'refunded') && within(p.createdAt))
        .map((p) => ({
          gatewayRef: p.id,
          kind: 'payment' as const,
          amountPaise: p.amountPaise,
          currency: p.currency,
          feePaise: p.feePaise ?? 0,
          taxPaise: p.taxPaise ?? 0,
          txAt: p.createdAt,
        })),
      ...[...this.refunds.values()]
        .filter((r) => r.status === 'processed' && within(r.createdAt))
        .map((r) => ({
          gatewayRef: r.id,
          kind: 'refund' as const,
          amountPaise: r.amountPaise,
          currency: 'INR',
          txAt: r.createdAt,
          raw: { paymentId: r.paymentId },
        })),
      ...this.chargebacks
        .filter((c) => within(c.createdAt))
        .map((c) => ({
          gatewayRef: c.id,
          kind: 'chargeback' as const,
          amountPaise: c.amountPaise,
          currency: 'INR',
          txAt: c.createdAt,
          raw: { paymentId: c.paymentId },
        })),
    ];
  }

  parseSettlement(payload: string): SettlementEntry[] {
    const lines = payload.trim().split(/\r?\n/);
    if (lines.length === 0) return [];
    const header = lines[0]!.toLowerCase().split(',').map((s) => s.trim());
    const idxRef = header.indexOf('gateway_ref');
    const idxAmt = header.indexOf('amount_paise');
    const idxAt = header.indexOf('tx_at');
    const idxCur = header.indexOf('currency');
    if (idxRef === -1 || idxAmt === -1 || idxAt === -1) {
      throw new Error('Mock CSV requires header columns: gateway_ref, amount_paise, tx_at (currency optional)');
    }
    const entries: SettlementEntry[] = [];
    for (let i = 1; i < lines.length; i += 1) {
      const raw = lines[i]!.trim();
      if (!raw) continue;
      const cols = raw.split(',').map((s) => s.trim());
      const ref = cols[idxRef];
      const amt = Number(cols[idxAmt]);
      const at = new Date(cols[idxAt]!);
      const currency = idxCur >= 0 && cols[idxCur] ? cols[idxCur]! : 'INR';
      if (!ref || !Number.isFinite(amt) || Number.isNaN(at.getTime())) {
        throw new Error(`Mock CSV row ${i + 1} is malformed`);
      }
      entries.push({ gatewayRef: ref, amountPaise: amt, currency, txAt: at });
    }
    return entries;
  }
}

/** The one instance setup registers and tests script. */
export const testGateway = new TestGateway();
