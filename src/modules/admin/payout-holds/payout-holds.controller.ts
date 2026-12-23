import { and, desc, eq } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { payoutHolds } from '@/db/schema/index.js';
import { gateMoneyAction } from '@/shared/approvals/gate.js';
import { ok } from '@/shared/http/envelope.js';
import { createHold, releaseHold } from '@/shared/settlement/holds.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import type {
  CreateHoldBody,
  ListHoldsQuery,
  ReleaseHoldBody,
} from './payout-holds.validators.js';

export async function listHolds(input: { query: z.infer<typeof ListHoldsQuery> }) {
  const conds = [];
  if (input.query.storeId) conds.push(eq(payoutHolds.storeId, input.query.storeId));
  if (input.query.status) conds.push(eq(payoutHolds.status, input.query.status));
  const rows = await db.query.payoutHolds.findMany({
    where: conds.length > 0 ? and(...conds) : undefined,
    orderBy: desc(payoutHolds.createdAt),
    limit: input.query.limit,
  });
  return ok(
    rows.map((r) => ({
      id: r.id,
      storeId: r.storeId,
      disputeId: r.disputeId,
      payoutId: r.payoutId,
      amountPaise: Number(r.amountPaise),
      reason: r.reason,
      status: r.status,
      createdAt: r.createdAt.toISOString(),
      releasedAt: r.releasedAt ? r.releasedAt.toISOString() : null,
      releasedReason: r.releasedReason,
    })),
  );
}

export async function postHold(input: { body: z.infer<typeof CreateHoldBody>; auth: AccessTokenPayload }) {
  const { body, auth } = input;
  const r = await db.transaction(async (tx) => {
    const created = await createHold(
      { storeId: body.storeId, disputeId: body.disputeId, amountPaise: body.amountPaise, reason: body.reason, adminId: auth.sub },
      { tx },
    );
    await gateMoneyAction(tx, {
      auth,
      action: 'payout_hold.create',
      resourceKind: 'payout_hold',
      resourceId: created.holdId,
      approval: {
        kind: 'payout_hold',
        // The hold does not exist when the second admin approves, so the approval is about the dispute.
        subjectId: body.disputeId,
        payload: { storeId: body.storeId, disputeId: body.disputeId, amountPaise: body.amountPaise },
        amountPaise: body.amountPaise,
        approvalId: body.approvalId,
        reason: body.reason,
      },
      after: { storeId: body.storeId, disputeId: body.disputeId, amountPaise: body.amountPaise },
    });
    return created;
  });
  return ok(r);
}

export async function postRelease(input: {
  id: string;
  body: z.infer<typeof ReleaseHoldBody>;
  auth: AccessTokenPayload;
}) {
  const { body, auth } = input;
  const r = await db.transaction(async (tx) => {
    const released = await releaseHold({ holdId: input.id, reason: body.reason, adminId: auth.sub }, { tx });
    const [hold] = await tx.select().from(payoutHolds).where(eq(payoutHolds.id, input.id)).limit(1);
    await gateMoneyAction(tx, {
      auth,
      action: 'payout_hold.release',
      resourceKind: 'payout_hold',
      resourceId: input.id,
      approval: {
        kind: 'payout_hold_release',
        subjectId: input.id,
        payload: { holdId: input.id },
        amountPaise: Number(hold?.amountPaise ?? 0),
        approvalId: body.approvalId,
        reason: body.reason,
      },
      after: { creditAdjustmentId: released.creditAdjustmentId },
    });
    return released;
  });
  return ok(r);
}
