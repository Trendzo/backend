/**
 * The ONE place a retailer account + its store are created together. Used by guest mint,
 * phone signup and admin provisioning, so the two rows can never drift apart (the store
 * always exists, the first account is always its single owner, fee/operations defaults always
 * come from the admin settings).
 */
import { retailerAccounts, retailerStores } from '@/db/schema/index.js';
import type { db } from '@/db/client.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { STORE_DEFAULT_SETTINGS } from '@/shared/settings/definitions.js';
import { readSettings } from '@/shared/settings/registry.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type StoreLocation = {
  lat: number;
  lng: number;
  address: string;
  pincode?: string | undefined;
  stateCode?: string | undefined;
};

export type WorkspaceInput = {
  /** 'guest' = device credential only; 'active' = a signed-up retailer (unverified until KYC). */
  status: 'guest' | 'active';
  /** What customers and staff see as the store's name. */
  storeName: string;
  /** E.164; '' for a guest. */
  phone?: string;
  email?: string | null;
  passwordHash?: string | null;
  ownerName?: string | null;
  location?: StoreLocation | null | undefined;
  /** Admin provisioning may set the commercial terms explicitly; otherwise the settings defaults apply. */
  platformFeeBp?: number;
};

export async function createRetailerWorkspace(tx: Tx, input: WorkspaceInput) {
  const defaults = await readSettings(STORE_DEFAULT_SETTINGS);
  const storeId = newId(IdPrefix.Store);
  const accountId = newId(IdPrefix.Retailer);
  const loc = input.location ?? null;

  await tx.insert(retailerStores).values({
    id: storeId,
    legalEntityId: accountId,
    legalName: input.storeName,
    address: loc?.address ?? null,
    pincode: loc?.pincode ?? null,
    stateCode: loc?.stateCode ?? null,
    lat: loc?.lat ?? null,
    lng: loc?.lng ?? null,
    status: 'onboarding',
    platformFeeBp: input.platformFeeBp ?? defaults.platformFeeBp,
    payoutCadenceDays: defaults.payoutCadenceDays,
    handlingFeePaise: defaults.handlingFeePaise,
    convenienceFeePaise: defaults.convenienceFeePaise,
    lowStockThreshold: defaults.lowStockThreshold,
    autoAcceptOrders: defaults.autoAcceptOrders,
    posBillingEnabled: defaults.posBillingEnabled,
  });
  await tx.insert(retailerAccounts).values({
    id: accountId,
    storeId,
    email: input.email ?? null,
    passwordHash: input.passwordHash ?? null,
    legalName: input.ownerName ?? null,
    phone: input.phone ?? '',
    subRole: 'owner',
    status: input.status,
  });
  return { accountId, storeId };
}
