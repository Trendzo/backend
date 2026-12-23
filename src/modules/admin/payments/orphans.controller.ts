/**
 * Admin desk for captured payments no order could accept (gateway_capture_orphans).
 *
 * The refund itself is automatic (outbox job `orphan.refund`); this desk is for the ones that
 * could not complete: the gateway refused (`refund_failed`) or an admin must close one that was
 * handled out of band.
 */
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { gatewayCaptureOrphans } from '@/db/schema/index.js';
import { recordAudit } from '@/shared/audit.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { probeGatewayRefund } from '@/shared/payments/gateway-refund.js';
import { attemptOrphanRefund, orphanRefundKey } from '@/shared/payments/orphan-capture.js';
import type { ListOrphansQuery, ResolveOrphanBody } from './orphans.validators.js';

type Auth = AccessTokenPayload;

export async function listOrphans(query: z.infer<typeof ListOrphansQuery>) {
  const unresolvedOnly = query.status === undefined;
  const rows = await db.query.gatewayCaptureOrphans.findMany({
    where: query.status
      ? eq(gatewayCaptureOrphans.status, query.status)
      : unresolvedOnly
        ? isNull(gatewayCaptureOrphans.resolvedAt)
        : undefined,
    orderBy: desc(gatewayCaptureOrphans.createdAt),
    limit: query.limit,
  });
  return ok(rows);
}

export async function retryOrphanRefund(input: { id: string; auth: Auth; requestId: string }) {
  const orphan = await db.query.gatewayCaptureOrphans.findFirst({
    where: eq(gatewayCaptureOrphans.id, input.id),
  });
  if (!orphan) throw AppError.notFound('Orphaned capture not found');
  if (orphan.resolvedAt) {
    throw new AppError(409, ErrorCode.InvalidState, 'This orphaned capture is already resolved');
  }
  await recordAudit({
    actor: input.auth,
    action: 'payment.orphan_retry_refund',
    resourceKind: 'gateway_capture_orphan',
    resourceId: orphan.id,
    before: { status: orphan.status },
    after: null,
    requestId: input.requestId,
  });
  const outcome = await attemptOrphanRefund(db, orphan.id);
  if (outcome === 'skipped') {
    throw new AppError(409, ErrorCode.InvalidState, `Refund is already ${orphan.status} — nothing to retry`);
  }
  return ok({ id: orphan.id, outcome });
}

export async function resolveOrphan(input: {
  id: string;
  auth: Auth;
  body: z.infer<typeof ResolveOrphanBody>;
  requestId: string;
}) {
  const orphan = await db.query.gatewayCaptureOrphans.findFirst({ where: eq(gatewayCaptureOrphans.id, input.id) });
  if (!orphan) throw AppError.notFound('Orphaned capture not found');
  // An orphan we ever tried to refund may already be refunded at the gateway; closing it by hand then
  // would leave an admin free to refund the customer again elsewhere. Ask the gateway first.
  if (orphan.attempts > 0 || orphan.gatewayRefundRef) {
    const probe = await probeGatewayRefund({
      key: orphanRefundKey(orphan),
      sourceGatewayRef: orphan.gatewayPaymentId,
      gatewayRef: orphan.gatewayRefundRef,
    });
    if (probe.kind === 'unreachable') {
      throw new AppError(502, ErrorCode.PaymentFailed, `Could not confirm with the gateway (${probe.message}) — nothing was changed`);
    }
    if (probe.kind === 'found' && probe.refund.status !== 'failed') {
      throw new AppError(
        409,
        ErrorCode.InvalidState,
        `The gateway already has a refund for this capture (${probe.refund.status}). Use Retry to sync it instead of resolving by hand.`,
      );
    }
  }
  const resolved = await db.transaction(async (tx) => {
    // Only a refund that is not moving may be closed by hand; one in flight would be paid twice.
    const [row] = await tx
      .update(gatewayCaptureOrphans)
      .set({
        status: 'resolved_manually',
        resolvedAt: new Date(),
        resolvedByAdminId: input.auth.sub,
        resolutionNote: input.body.note,
      })
      .where(
        and(
          eq(gatewayCaptureOrphans.id, input.id),
          inArray(gatewayCaptureOrphans.status, ['open', 'refund_failed']),
          // A send that began after the gateway check above changes this and voids the decision.
          eq(gatewayCaptureOrphans.attempts, orphan.attempts),
          isNull(gatewayCaptureOrphans.resolvedAt),
        ),
      )
      .returning({ id: gatewayCaptureOrphans.id });
    if (!row) return null;
    await recordAudit(
      {
        actor: input.auth,
        action: 'payment.orphan_resolved',
        resourceKind: 'gateway_capture_orphan',
        resourceId: input.id,
        before: null,
        after: { status: 'resolved_manually' },
        note: input.body.note,
        requestId: input.requestId,
      },
      { tx },
    );
    return row;
  });
  if (!resolved) {
    throw new AppError(409, ErrorCode.InvalidState, 'Only an open or failed orphaned capture can be resolved by hand');
  }
  return ok({ id: input.id, status: 'resolved_manually' as const });
}
