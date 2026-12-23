import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { suppliers } from '@/db/schema/index.js';
import { recordAudit } from '@/shared/audit.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { violatesConstraint } from '@/shared/db/errors.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { compact } from '@/shared/object.js';
import { loadStore } from '@/shared/purchases/bill-context.js';
import { storeIdOf } from '@/shared/retailer/store-scope.js';
import { sellerStateCode } from '@/shared/store/seller-identity.js';
import type { CreateSupplierBody, ListSuppliersQuery, UpdateSupplierBody } from './suppliers.validators.js';

type Auth = AccessTokenPayload;

const duplicate = (err: unknown) => {
  if (violatesConstraint(err, 'suppliers_store_gstin_uq')) {
    throw AppError.conflict(ErrorCode.DuplicateSupplier, 'A supplier with this GSTIN already exists');
  }
  throw err;
};

async function owned(storeId: string, id: string) {
  const row = await db.query.suppliers.findFirst({ where: and(eq(suppliers.id, id), eq(suppliers.storeId, storeId)) });
  if (!row) throw new AppError(404, ErrorCode.NotFound, 'Supplier not found');
  return row;
}

export async function listSuppliers(input: { auth: Auth; query: z.infer<typeof ListSuppliersQuery> }) {
  const storeId = await storeIdOf(input.auth.sub);
  const rows = await db.query.suppliers.findMany({
    where: and(eq(suppliers.storeId, storeId), input.query.archived ? undefined : isNull(suppliers.archivedAt)),
    orderBy: asc(suppliers.name),
  });
  return ok(rows);
}

export async function getSupplier(input: { auth: Auth; id: string }) {
  return ok(await owned(await storeIdOf(input.auth.sub), input.id));
}

export async function createSupplier(input: { auth: Auth; body: z.infer<typeof CreateSupplierBody> }) {
  const storeId = await storeIdOf(input.auth.sub);
  const { gstin, stateCode, ...rest } = input.body;
  const state = gstin ? gstin.slice(0, 2) : (stateCode ?? sellerStateCode(await loadStore(db, storeId)));
  return db
    .transaction(async (tx) => {
      const [row] = await tx
        .insert(suppliers)
        .values({ ...compact(rest), id: newId(IdPrefix.Supplier), storeId, gstin: gstin ?? null, stateCode: state })
        .returning();
      await recordAudit(
        { actor: input.auth, action: 'supplier.create', resourceKind: 'supplier', resourceId: row!.id, after: row! },
        { tx },
      );
      return ok(row!);
    })
    .catch(duplicate);
}

export async function updateSupplier(input: { auth: Auth; id: string; body: z.infer<typeof UpdateSupplierBody> }) {
  const storeId = await storeIdOf(input.auth.sub);
  const before = await owned(storeId, input.id);
  const { archived, ...rest } = input.body;
  const gstin = rest.gstin === undefined ? before.gstin : rest.gstin;
  return db
    .transaction(async (tx) => {
      const [row] = await tx
        .update(suppliers)
        .set({
          ...compact(rest),
          stateCode: gstin ? gstin.slice(0, 2) : (rest.stateCode ?? before.stateCode),
          ...(archived !== undefined && { archivedAt: archived ? (before.archivedAt ?? new Date()) : null }),
          updatedAt: sql`now()`,
        })
        .where(eq(suppliers.id, before.id))
        .returning();
      await recordAudit(
        { actor: input.auth, action: 'supplier.update', resourceKind: 'supplier', resourceId: before.id, before, after: row! },
        { tx },
      );
      return ok(row!);
    })
    .catch(duplicate);
}
