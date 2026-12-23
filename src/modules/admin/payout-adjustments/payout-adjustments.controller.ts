import { and, desc, eq } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { payoutAdjustments } from '@/db/schema/index.js';
import { gateMoneyAction } from '@/shared/approvals/gate.js';
import { ok } from '@/shared/http/envelope.js';
import { recordAdjustment } from '@/shared/settlement/adjustments.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import type {
  CreateAdjustmentBody,
  ListAdjustmentsQuery,
} from './payout-adjustments.validators.js';

export async function listAdjustments(input: { query: z.infer<typeof ListAdjustmentsQuery> }) {
  const conds = [];
  if (input.query.storeId) conds.push(eq(payoutAdjustments.storeId, input.query.storeId));
  if (input.query.payoutId) conds.push(eq(payoutAdjustments.payoutId, input.query.payoutId));
  const rows = await db.query.payoutAdjustments.findMany({
    where: conds.length > 0 ? and(...conds) : undefined,
    orderBy: desc(payoutAdjustments.createdAt),
    limit: input.query.limit,
  });
  return ok(
    rows.map((r) => ({
      id: r.id,
      storeId: r.storeId,
      payoutId: r.payoutId,
      direction: r.direction,
      amountPaise: Number(r.amountPaise),
      reason: r.reason,
      createdByAdminId: r.createdByAdminId,
      createdAt: r.createdAt.toISOString(),
    })),
  );
}

export async function postAdjustment(input: {
  body: z.infer<typeof CreateAdjustmentBody>;
  auth: AccessTokenPayload;
}) {
  const { body, auth } = input;
  const r = await db.transaction(async (tx) => {
    const created = await recordAdjustment(
      { storeId: body.storeId, direction: body.direction, amountPaise: body.amountPaise, reason: body.reason, adminId: auth.sub },
      { tx },
    );
    await gateMoneyAction(tx, {
      auth,
      action: 'payout_adjustment.create',
      resourceKind: 'payout_adjustment',
      resourceId: created.adjustmentId,
      approval: {
        kind: 'payout_adjustment',
        // The adjustment does not exist when the second admin approves, so the approval is about the store.
        subjectId: body.storeId,
        payload: { storeId: body.storeId, direction: body.direction, amountPaise: body.amountPaise },
        amountPaise: body.amountPaise,
        approvalId: body.approvalId,
        reason: body.reason,
      },
      after: { storeId: body.storeId, direction: body.direction, amountPaise: body.amountPaise },
    });
    return created;
  });
  return ok(r);
}
