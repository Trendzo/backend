/**
 * Admin: repair money stranded by the pre-atomic order lifecycle (delivered COD still pending,
 * cancelled-and-paid with no refund, redeemed points never restored). See `repairStrandedOrderMoney`.
 *
 * A real run creates refunds that go to the gateway, so it is gated like every other money action:
 * a second admin approves the EXACT plan (the approval is bound to the per-order list and refund
 * amounts), and the run is then confined to that plan, so an order that becomes stranded between
 * the preview and the run is never touched unapproved.
 */
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { gateMoneyAction } from '@/shared/approvals/gate.js';
import { recordAudit } from '@/shared/audit.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { ok } from '@/shared/http/envelope.js';
import {
  repairStrandedOrderMoney,
  type RepairPlan,
  type RepairReport,
} from '@/shared/orders/repair-money.js';
import type { RepairOrderMoneyBody } from './order-money-repair.validators.js';

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function planOf(preview: RepairReport): {
  scope: RepairPlan;
  /** What the approval is bound to: ids and refund amounts, in a stable order. */
  payload: Record<string, unknown>;
  refundPaise: number;
} {
  const refunds = [...preview.cancelRefunds].sort((a, b) => byId(a.orderId, b.orderId));
  const scope: RepairPlan = {
    cod: preview.codSettled.map((r) => r.orderId).sort(byId),
    refund: refunds.map((r) => r.orderId),
    points: preview.pointsRestored.map((r) => r.orderId).sort(byId),
  };
  return {
    scope,
    payload: {
      cod: scope.cod,
      refund: refunds.map((r) => ({ orderId: r.orderId, totalRefundPaise: r.totalRefundPaise })),
      points: scope.points,
    },
    refundPaise: refunds.reduce((sum, r) => sum + r.totalRefundPaise, 0),
  };
}

export async function repairOrderMoney(input: {
  auth: AccessTokenPayload;
  body: z.infer<typeof RepairOrderMoneyBody>;
  requestId?: string | undefined;
}) {
  const { auth, body } = input;
  // The preview is the same code as the real run, rolled back, so it cannot disagree with it.
  const preview = await repairStrandedOrderMoney(db, { dryRun: true });
  if (body.dryRun) return ok(preview);

  const plan = planOf(preview);
  const total = plan.scope.cod.length + plan.scope.refund.length + plan.scope.points.length;
  if (total === 0) return ok({ ...preview, dryRun: false });

  // Approval is consumed in its own transaction, before the per-order work: each order below then
  // commits atomically with its own audit row, and a crash mid-run leaves a rerun (which needs a
  // fresh approval for what remains) rather than a half-recorded one.
  await db.transaction((tx) =>
    gateMoneyAction(tx, {
      auth,
      action: 'orders.repair_money',
      resourceKind: 'order',
      approval: {
        kind: 'order_money_repair',
        subjectId: 'order-money-repair',
        payload: plan.payload,
        amountPaise: plan.refundPaise,
        approvalId: body.approvalId,
        reason: body.reason,
      },
      after: {
        cod: plan.scope.cod.length,
        refunds: plan.scope.refund.length,
        refundPaise: plan.refundPaise,
        points: plan.scope.points.length,
      },
      requestId: input.requestId,
    }),
  );

  const report = await repairStrandedOrderMoney(db, {
    dryRun: false,
    scope: plan.scope,
    onRepaired: (tx, done) =>
      recordAudit(
        {
          actor: auth,
          action: `orders.repair_${done.step}`,
          resourceKind: 'order',
          resourceId: done.orderId,
          after: done.detail,
          ...(input.requestId ? { requestId: input.requestId } : {}),
        },
        { tx },
      ),
  });
  return ok(report);
}
