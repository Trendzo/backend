import { desc, eq } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { postPayoutRecoveries } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import type { CancelRecoveryBody, ListRecoveriesQuery } from './recovery.validators.js';
import { gateMoneyAction } from '@/shared/approvals/gate.js';
import { casStatus } from '@/shared/db/cas.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';

function shapeRow(
  r: typeof postPayoutRecoveries.$inferSelect & {
    store?: { legalName: string; id: string } | null;
  },
) {
  return {
    id: r.id,
    refundId: r.refundId,
    orderId: r.orderId,
    retailerId: r.store?.id ?? r.storeId,
    retailerName: r.store?.legalName ?? r.storeId,
    payoutCycleId: r.payoutCycleId ?? null,
    refundedPaise: r.refundedPaise,
    plannedDebitPaise: r.plannedDebitPaise,
    status: r.status,
    reason: r.reason,
    createdAt: r.createdAt.toISOString(),
    scheduledFor: r.scheduledFor.toISOString(),
    settledAt: r.settledAt ? r.settledAt.toISOString() : null,
  };
}

export async function listRecoveries(input: {
  query: z.infer<typeof ListRecoveriesQuery>;
}) {
  const rows = await db.query.postPayoutRecoveries.findMany({
    where: input.query.status
      ? eq(postPayoutRecoveries.status, input.query.status)
      : undefined,
    orderBy: desc(postPayoutRecoveries.createdAt),
    limit: input.query.limit,
    with: { store: true },
  });
  return ok(rows.map(shapeRow));
}

export async function cancelRecovery(input: {
  id: string;
  body: z.infer<typeof CancelRecoveryBody>;
  auth: AccessTokenPayload;
}) {
  const { id, body, auth } = input;
  const r = await db.query.postPayoutRecoveries.findFirst({
    where: eq(postPayoutRecoveries.id, id),
  });
  if (!r) throw new AppError(404, ErrorCode.NotFound, 'Recovery row not found');
  await db.transaction(async (tx) => {
    // Only a still-planned recovery can be waived; a debited one is already in a payout.
    await casStatus(tx, postPayoutRecoveries, id, 'planned', { status: 'cancelled' });
    await gateMoneyAction(tx, {
      auth,
      action: 'recovery.cancel',
      resourceKind: 'post_payout_recovery',
      resourceId: id,
      approval: {
        kind: 'recovery_cancel',
        subjectId: id,
        payload: { recoveryId: id },
        amountPaise: r.plannedDebitPaise,
        approvalId: body.approvalId,
        reason: body.reason,
      },
      before: { status: 'planned' },
      after: { status: 'cancelled', storeId: r.storeId, plannedDebitPaise: r.plannedDebitPaise },
    });
  });
  return ok({ id, status: 'cancelled' });
}
