/**
 * Send one refund to the gateway at most once, however many times we are asked.
 *
 * Both callers — a refund leg (`refund_disbursements`) and an orphaned capture
 * (`gateway_capture_orphans`) — can be re-driven: by the outbox after a timeout, by a worker that
 * died mid-call, by an admin. A refund sent twice is real money paid twice, so the rule is
 * LOOKUP BEFORE SEND: ask the gateway whether a refund stamped with our key already exists, and only
 * if not, create one (the adapter also sends the gateway's idempotency header, which covers a
 * replay inside its window; the lookup covers a lost response outside it).
 *
 * If the lookup itself fails we do NOT send blind — we cannot tell "never sent" from "sent and the
 * response was lost" — and report `indeterminate` so the caller retries later.
 *
 *   accepted       — the gateway has the refund. `final` = already processed; otherwise it is in
 *                    flight and settles (or bounces) later via its webhook.
 *   rejected       — definitive refusal (or the refund exists and has FAILED). Nothing is moving.
 *   indeterminate  — outcome unknown; retry. Never treat it as success or failure.
 */
import { getGateway, type GatewayRefund } from '@/shared/payments/gateway.js';

export type GatewayRefundOutcome =
  | { kind: 'accepted'; gatewayRef: string; final: boolean; at: Date }
  | { kind: 'rejected'; code: string; message: string }
  | { kind: 'indeterminate'; message: string };

export async function sendGatewayRefund(input: {
  /** Our stable id for this refund attempt — a leg id or an orphan id. */
  key: string;
  sourceGatewayRef: string;
  amountPaise: number;
}): Promise<GatewayRefundOutcome> {
  const gateway = getGateway();

  try {
    const existing = await gateway.findRefund({ sourceGatewayRef: input.sourceGatewayRef, key: input.key });
    if (existing) {
      if (existing.status === 'failed') {
        return { kind: 'rejected', code: 'gateway_refund_failed', message: `Gateway refund ${existing.id} failed` };
      }
      return { kind: 'accepted', gatewayRef: existing.id, final: existing.status === 'processed', at: existing.createdAt };
    }
  } catch (err) {
    return { kind: 'indeterminate', message: `refund lookup failed: ${(err as Error).message}` };
  }

  const result = await gateway.refund({
    key: input.key,
    sourceGatewayRef: input.sourceGatewayRef,
    amountPaise: input.amountPaise,
  });
  switch (result.status) {
    case 'accepted':
      return { kind: 'accepted', gatewayRef: result.gatewayRef, final: result.gatewayStatus === 'processed', at: result.acceptedAt };
    case 'rejected':
      return { kind: 'rejected', code: result.failureCode, message: result.failureMessage };
    case 'transient':
      return { kind: 'indeterminate', message: result.failureMessage };
  }
}

export type RefundProbe =
  | { kind: 'found'; refund: GatewayRefund }
  /** The gateway positively has no refund under this key. */
  | { kind: 'absent' }
  /** Could not ask. Never treat as absent: "unknown" is not "never sent". */
  | { kind: 'unreachable'; message: string };

/**
 * What does the gateway hold for this refund? By its refund id when we recorded one, else by our key
 * (stamped in the refund's notes). The one question every "may I treat this as not-sent / failed /
 * done?" decision asks — force-fail, resolving an orphan by hand, syncing an in-flight refund.
 */
export async function probeGatewayRefund(input: {
  key: string;
  sourceGatewayRef: string | null;
  gatewayRef: string | null;
}): Promise<RefundProbe> {
  const gateway = getGateway();
  try {
    if (input.gatewayRef) {
      const byRef = await gateway.fetchRefund(input.gatewayRef);
      if (byRef) return { kind: 'found', refund: byRef };
    }
    if (!input.sourceGatewayRef) return { kind: 'absent' };
    const byKey = await gateway.findRefund({ sourceGatewayRef: input.sourceGatewayRef, key: input.key });
    return byKey ? { kind: 'found', refund: byKey } : { kind: 'absent' };
  } catch (err) {
    return { kind: 'unreachable', message: (err as Error).message };
  }
}
