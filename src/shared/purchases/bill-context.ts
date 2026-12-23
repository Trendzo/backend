/** What taxing a bill depends on: the store, and the supplier if there is one. */
import { and, eq } from 'drizzle-orm';
import { retailerStores, suppliers } from '@/db/schema/index.js';
import type { Executor } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { sellerStateCode } from '@/shared/store/seller-identity.js';
import type { BillContext } from './bill-math.js';

export async function loadStore(exec: Executor, storeId: string) {
  const [store] = await exec.select().from(retailerStores).where(eq(retailerStores.id, storeId));
  if (!store) throw new AppError(404, ErrorCode.NotFound, 'Store not found');
  return store;
}

/** The store's own supplier, open for business. */
export async function activeSupplier(
  exec: Executor,
  storeId: string,
  supplierId: string,
  opts: { allowArchived?: boolean } = {},
) {
  const [supplier] = await exec
    .select()
    .from(suppliers)
    .where(and(eq(suppliers.id, supplierId), eq(suppliers.storeId, storeId)));
  if (!supplier) throw new AppError(404, ErrorCode.NotFound, 'Supplier not found');
  if (supplier.archivedAt && !opts.allowArchived) {
    throw new AppError(409, ErrorCode.InvalidState, `${supplier.name} is archived: restore the supplier first`);
  }
  return supplier;
}

export async function billContext(
  exec: Executor,
  storeId: string,
  bill: { supplierId?: string | null | undefined; reverseCharge: boolean },
) {
  const store = await loadStore(exec, storeId);
  const supplier = bill.supplierId ? await activeSupplier(exec, storeId, bill.supplierId) : null;
  const ctx: BillContext = {
    split: supplier && supplier.stateCode !== sellerStateCode(store) ? 'inter_state' : 'intra_state',
    supplierRegistered: Boolean(supplier?.gstin),
    reverseCharge: bill.reverseCharge,
    composition: store.gstScheme === 'composition',
  };
  return { store, supplier, ctx };
}
