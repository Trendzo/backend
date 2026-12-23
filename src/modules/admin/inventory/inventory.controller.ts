import { and, desc, eq, isNull } from 'drizzle-orm';
import type { z } from 'zod';
import { lastStockEntry, setStockContext, visibleStockEntries } from '@/shared/inventory/stock-context.js';
import { db } from '@/db/client.js';
import {
  inventoryAdjustments,
  inventoryReservations,
  variants,
} from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { recordAudit } from '@/shared/audit.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import type {
  CreateAdjustmentBody,
  ListAdjustmentsQuery,
  ListReservationsQuery,
} from './inventory.validators.js';

type Auth = AccessTokenPayload;

export async function listAdjustments(input: {
  query: z.infer<typeof ListAdjustmentsQuery>;
}) {
  const { variantId, reason, limit } = input.query;
  const conditions = [visibleStockEntries()];
  if (variantId) conditions.push(eq(inventoryAdjustments.variantId, variantId));
  if (reason) conditions.push(eq(inventoryAdjustments.reason, reason));

  const rows = await db.query.inventoryAdjustments.findMany({
    where: and(...conditions),
    orderBy: desc(inventoryAdjustments.at),
    limit,
  });
  return ok(rows);
}

export async function createAdjustment(input: {
  auth: Auth;
  body: z.infer<typeof CreateAdjustmentBody>;
  requestId: string;
}) {
  const { auth, body, requestId } = input;
  const { variant, newStock, id } = await db.transaction(async (tx) => {
    // Locked: a sale landing between the read and the write would be overwritten.
    const [variant] = await tx.select().from(variants).where(eq(variants.id, body.variantId)).for('update');
    if (!variant) throw new AppError(404, ErrorCode.NotFound, 'Variant not found');
    const newStock = variant.stock + body.delta;
    if (newStock < 0) {
      throw new AppError(409, ErrorCode.InvalidState, 'Adjustment would make stock negative');
    }
    await setStockContext(tx, {
      reason: body.reason,
      actorKind: 'admin',
      actorId: auth.sub,
      refKind: body.refKind,
      refId: body.refId,
      note: body.note,
    });
    await tx.update(variants).set({ stock: newStock }).where(eq(variants.id, variant.id));
    return { variant, newStock, id: (await lastStockEntry(tx, variant.id)).id };
  });

  await recordAudit({
    actor: auth,
    action: 'inventory.adjust',
    resourceKind: 'variant',
    resourceId: variant.id,
    before: { stock: variant.stock },
    after: { stock: newStock },
    requestId,
  });

  return ok({ id, variantId: variant.id, newStock });
}

export async function listReservations(input: {
  query: z.infer<typeof ListReservationsQuery>;
}) {
  const { variantId, ownerKind, active, limit } = input.query;
  const conditions = [];
  if (variantId) conditions.push(eq(inventoryReservations.variantId, variantId));
  if (ownerKind) conditions.push(eq(inventoryReservations.ownerKind, ownerKind));
  if (active === true) {
    conditions.push(isNull(inventoryReservations.releasedAt));
  }
  const rows = await db.query.inventoryReservations.findMany({
    where: conditions.length > 0 ? and(...conditions) : undefined,
    orderBy: desc(inventoryReservations.reservedAt),
    limit,
  });
  return ok(rows);
}
