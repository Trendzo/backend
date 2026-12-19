/**
 * Deterministic stand-in for a payment gateway, registered by test/setup.ts. It lives under
 * `test/` on purpose: the runtime app ships no mock gateway, so no configuration can select
 * one. Capture and refund always succeed; the settlement parser takes a small CSV with
 * header `gateway_ref,amount_paise,tx_at` (`currency` optional, default INR).
 */
import type {
  CaptureInput,
  CaptureResult,
  PaymentGateway,
  RefundInput,
  RefundResult,
  SettlementEntry,
} from '../../src/shared/payments/gateway.js';

export class TestGateway implements PaymentGateway {
  readonly name = 'mock';

  async capture(input: CaptureInput): Promise<CaptureResult> {
    return { status: 'succeeded', gatewayRef: `MOCK-CAP-${input.paymentId.slice(-12)}`, settledAt: new Date() };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    return { status: 'succeeded', gatewayRef: `MOCK-RFD-${input.disbursementId.slice(-12)}`, settledAt: new Date() };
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
