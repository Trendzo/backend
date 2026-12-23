/**
 * Admin per-store order transitions + bulk.
 */
import { and, eq } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import {
  deliveryAttempts,
  orders,
  platformConfig,
  retailerAccounts,
} from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { recordAudit } from '@/shared/audit.js';
import { notify, notifySummaryToStoreOwners } from '@/shared/notify.js';
import { logTransitionMarker, transitionOrder } from '@/shared/orders/transition.js';
import { completeDelivery } from '@/shared/orders/complete-delivery.js';
import type { OrderStatus } from '@/shared/orders/state-machine.js';
import type { Tx } from '@/shared/db/executor.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import type {
  BulkOrderIdsBody,
  HandoverBody,
  MarkDeliveredBody,
  MarkUndeliveredBody,
  RequestCancelBody,
} from './store-orders.validators.js';

type Auth = AccessTokenPayload;

async function ownedOrderOr404(orderId: string, storeId: string) {
  const order = await db.query.orders.findFirst({
    where: and(eq(orders.id, orderId), eq(orders.storeId, storeId)),
    columns: { id: true, status: true, storeId: true },
  });
  if (!order) throw new AppError(404, ErrorCode.NotFound, 'Order not found for this store');
  return order;
}

/**
 * One admin action = the order move AND its audit row in a single transaction, so the trail
 * commits or rolls back with the change it describes (never an action without a record, or a
 * record of an action that rolled back).
 */
async function withAudit<T>(
  input: {
    auth: Auth;
    storeId: string;
    orderId: string;
    requestId: string;
    action: string;
    note?: string;
  },
  step: (tx: Tx) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    const result = await step(tx);
    await recordAudit(
      {
        actor: input.auth,
        action: input.action,
        resourceKind: 'order',
        resourceId: input.orderId,
        impersonatedStoreId: input.storeId,
        ...(input.note !== undefined ? { note: input.note } : {}),
        requestId: input.requestId,
      },
      { tx },
    );
    return result;
  });
}

async function notifyOwners(
  storeId: string,
  payload: { title: string; body?: string; deepLink?: string },
): Promise<void> {
  const owners = await db.query.retailerAccounts.findMany({
    where: eq(retailerAccounts.storeId, storeId),
  });
  await Promise.all(
    owners.map((o) =>
      notify({
        recipientKind: 'retailer',
        recipientId: o.id,
        kind: 'system',
        title: payload.title,
        body: payload.body ?? null,
        deepLink: payload.deepLink ?? null,
      }),
    ),
  );
}

export async function acceptOrder(input: {
  auth: Auth;
  storeId: string;
  orderId: string;
  requestId: string;
}) {
  await ownedOrderOr404(input.orderId, input.storeId);
  const result = await withAudit({ ...input, action: 'order.accept' }, (tx) =>
    transitionOrder(tx, {
      orderId: input.orderId,
      toStatus: 'accepted',
      actorType: 'admin',
      actorId: input.auth.sub,
      reason: 'admin_accepted',
    }),
  );
  await notifyOwners(input.storeId, {
    title: 'Admin accepted an order',
    deepLink: `/retailer/orders/${input.orderId}`,
  });
  return ok(result);
}

export async function packOrder(input: {
  auth: Auth;
  storeId: string;
  orderId: string;
  requestId: string;
}) {
  await ownedOrderOr404(input.orderId, input.storeId);
  const result = await withAudit({ ...input, action: 'order.pack' }, (tx) =>
    transitionOrder(tx, {
      orderId: input.orderId,
      toStatus: 'packed',
      actorType: 'admin',
      actorId: input.auth.sub,
      reason: 'admin_packed',
    }),
  );
  await notifyOwners(input.storeId, {
    title: 'Admin marked order packed',
    deepLink: `/retailer/orders/${input.orderId}`,
  });
  return ok(result);
}

export async function handoverOrder(input: {
  auth: Auth;
  storeId: string;
  orderId: string;
  body: z.infer<typeof HandoverBody>;
  requestId: string;
}) {
  await ownedOrderOr404(input.orderId, input.storeId);
  // Mirror the retailer handover: if a driver is dispatched (assigned + code) and no external
  // courier is named, the admin must supply the driver's handoff code — same wrong-driver guard.
  const order = await db.query.orders.findFirst({
    where: eq(orders.id, input.orderId),
    columns: { assignedAgentId: true, agentHandoffCode: true },
  });
  if (order?.assignedAgentId && order.agentHandoffCode && !input.body.agentName) {
    const submitted = input.body.handoffCode?.trim().toUpperCase();
    if (!submitted) {
      throw new AppError(
        400,
        ErrorCode.ValidationError,
        'Enter the handoff code shown in the driver’s app to complete the handover',
      );
    }
    if (submitted !== order.agentHandoffCode) {
      throw new AppError(
        400,
        ErrorCode.ValidationError,
        'Incorrect handoff code — verify you are handing to the dispatched driver',
      );
    }
  }
  const consumeCode = order?.assignedAgentId && order.agentHandoffCode && !input.body.agentName;
  const result = await withAudit({ ...input, action: 'order.handover' }, async (tx) => {
    // The code is spent with the move, so a handover that fails does not burn it.
    if (consumeCode) {
      await tx.update(orders).set({ agentHandoffCode: null }).where(eq(orders.id, input.orderId));
    }
    return transitionOrder(tx, {
      orderId: input.orderId,
      toStatus: 'picked_up',
      actorType: 'admin',
      actorId: input.auth.sub,
      reason: 'admin_handover',
      metadata: input.body as Record<string, unknown>,
    });
  });
  return ok(result);
}

export async function departOrder(input: {
  auth: Auth;
  storeId: string;
  orderId: string;
  requestId: string;
}) {
  await ownedOrderOr404(input.orderId, input.storeId);
  const result = await withAudit({ ...input, action: 'order.depart' }, (tx) =>
    transitionOrder(tx, {
      orderId: input.orderId,
      toStatus: 'out_for_delivery',
      actorType: 'admin',
      actorId: input.auth.sub,
      reason: 'admin_departed',
    }),
  );
  return ok(result);
}

export async function markDelivered(input: {
  auth: Auth;
  storeId: string;
  orderId: string;
  body: z.infer<typeof MarkDeliveredBody>;
  requestId: string;
}) {
  const body = input.body as { note?: string; proofPhotoUrl?: string };
  await ownedOrderOr404(input.orderId, input.storeId);
  const transition = await withAudit({ ...input, action: 'order.mark_delivered' }, (tx) =>
    completeDelivery(tx, {
      orderId: input.orderId,
      actor: { type: 'admin', id: input.auth.sub },
      reason: 'admin_delivery_confirmed',
      attempt: {
        deliveryAgentId: null,
        note: body.note ?? null,
        proofPhotos: body.proofPhotoUrl ? [body.proofPhotoUrl] : [],
      },
    }),
  );
  await notifyOwners(input.storeId, {
    title: 'Admin marked order delivered',
    deepLink: `/retailer/orders/${input.orderId}`,
  });
  return ok(transition);
}

export async function markUndelivered(input: {
  auth: Auth;
  storeId: string;
  orderId: string;
  body: z.infer<typeof MarkUndeliveredBody>;
  requestId: string;
}) {
  await ownedOrderOr404(input.orderId, input.storeId);
  const cfg = await db.query.platformConfig.findFirst({
    where: eq(platformConfig.key, 'undelivered_retry_budget'),
  });
  const retryBudget = cfg && typeof cfg.value === 'number' ? (cfg.value as number) : 1;
  return withAudit({ ...input, action: 'order.mark_undelivered' }, async (tx) => {
    const existingAttempts = await tx
      .select({ attemptNumber: deliveryAttempts.attemptNumber })
      .from(deliveryAttempts)
      .where(eq(deliveryAttempts.orderId, input.orderId));
    const attemptsSoFar = existingAttempts.length;
    const nextAttempt = existingAttempts.reduce((m, a) => Math.max(m, a.attemptNumber), 0) + 1;
    await tx.insert(deliveryAttempts).values({
      id: newId(IdPrefix.DeliveryAttempt),
      orderId: input.orderId,
      deliveryAgentId: null,
      attemptNumber: nextAttempt,
      outcome: 'undelivered',
      notes: input.body.reason,
      proofPhotos: [],
    });
    await transitionOrder(tx, {
      orderId: input.orderId,
      toStatus: 'undelivered',
      actorType: 'admin',
      actorId: input.auth.sub,
      reason: input.body.reason,
      metadata: { attemptNumber: nextAttempt },
    });
    const totalAttempts = attemptsSoFar + 1;
    if (totalAttempts < 1 + retryBudget) {
      const retry = await transitionOrder(tx, {
        orderId: input.orderId,
        toStatus: 'out_for_delivery',
        actorType: 'system',
        actorId: 'system',
        reason: 'retry_within_budget',
        metadata: { retryNumber: totalAttempts + 1 },
      });
      return ok({ ...retry, retryWithinBudget: true });
    }
    const final = await transitionOrder(tx, {
      orderId: input.orderId,
      toStatus: 'returning_to_store',
      actorType: 'system',
      actorId: 'system',
      reason: 'retry_budget_exhausted',
      metadata: { totalAttempts },
    });
    return ok({ ...final, retryWithinBudget: false });
  });
}

export async function requestCancel(input: {
  auth: Auth;
  storeId: string;
  orderId: string;
  body: z.infer<typeof RequestCancelBody>;
  requestId: string;
}) {
  const order = await ownedOrderOr404(input.orderId, input.storeId);
  const marker = await withAudit(
    { ...input, orderId: order.id, action: 'order.request_cancel', note: input.body.reason },
    (tx) =>
      logTransitionMarker(tx, {
        orderId: order.id,
        toStatus: order.status as OrderStatus,
        actorType: 'admin',
        actorId: input.auth.sub,
        reason: 'cancel_requested',
        metadata: { requestedReason: input.body.reason },
      }),
  );
  return ok({ orderId: order.id, requestedReason: input.body.reason, ...marker });
}

export async function bulkAccept(input: {
  auth: Auth;
  storeId: string;
  body: z.infer<typeof BulkOrderIdsBody>;
  requestId: string;
}) {
  let accepted = 0;
  const skipped: string[] = [];
  const acceptedIds: string[] = [];
  for (const oid of input.body.orderIds) {
    try {
      await ownedOrderOr404(oid, input.storeId);
      await withAudit({ ...input, orderId: oid, action: 'order.accept' }, (tx) =>
        transitionOrder(tx, {
          orderId: oid,
          toStatus: 'accepted',
          actorType: 'admin',
          actorId: input.auth.sub,
          reason: 'admin_bulk_accept',
        }),
      );
      accepted++;
      acceptedIds.push(oid);
    } catch {
      skipped.push(oid);
    }
  }
  if (accepted > 0) {
    await notifySummaryToStoreOwners({
      storeId: input.storeId,
      action: 'accepted',
      count: accepted,
      deepLink: '/retailer/orders',
      sampleIds: acceptedIds,
    });
  }
  return ok({ accepted, skipped });
}

export async function bulkPack(input: {
  auth: Auth;
  storeId: string;
  body: z.infer<typeof BulkOrderIdsBody>;
  requestId: string;
}) {
  let packed = 0;
  const skipped: string[] = [];
  const packedIds: string[] = [];
  for (const oid of input.body.orderIds) {
    try {
      await ownedOrderOr404(oid, input.storeId);
      await withAudit({ ...input, orderId: oid, action: 'order.pack' }, (tx) =>
        transitionOrder(tx, {
          orderId: oid,
          toStatus: 'packed',
          actorType: 'admin',
          actorId: input.auth.sub,
          reason: 'admin_bulk_pack',
        }),
      );
      packed++;
      packedIds.push(oid);
    } catch {
      skipped.push(oid);
    }
  }
  if (packed > 0) {
    await notifySummaryToStoreOwners({
      storeId: input.storeId,
      action: 'packed',
      count: packed,
      deepLink: '/retailer/orders',
      sampleIds: packedIds,
    });
  }
  return ok({ packed, skipped });
}
