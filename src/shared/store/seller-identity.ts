/**
 * Finance code (invoices, credit notes, GSTR-1, place of supply, commission invoices) needs a
 * seller's tax identity. Those columns are nullable on `retailer_stores` because a store exists
 * before it is verified; this is the single place that narrows them. A store that has sold
 * something has been verified, so a missing field here is corrupt data, and fails loudly
 * instead of printing a blank GSTIN on an invoice.
 */
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';

export type SellerIdentity = {
  registeredName: string;
  gstin: string;
  pan: string | null;
  address: string;
  stateCode: string;
};

/** A seller (or, for commission invoices, a store as recipient) as the party block of a tax document. */
export function invoiceParty(store: Parameters<typeof sellerIdentity>[0]) {
  const s = sellerIdentity(store);
  return { name: s.registeredName, address: s.address, gstin: s.gstin, stateCode: s.stateCode };
}

/** A GSTIN begins with its state's code and is verified; the typed state is only the fallback. */
const gstStateOf = (store: { gstin: string | null; stateCode: string | null }) =>
  /^\d{2}/.exec(store.gstin ?? '')?.[0] ?? store.stateCode;

export function sellerIdentity(store: {
  id: string;
  legalName: string;
  registeredName: string | null;
  gstin: string | null;
  pan: string | null;
  address: string | null;
  stateCode: string | null;
}): SellerIdentity {
  const stateCode = gstStateOf(store);
  if (!store.gstin || !store.address || !stateCode) {
    throw new AppError(
      409,
      ErrorCode.VerificationRequired,
      `Store ${store.id} has no verified tax identity (GSTIN, address and state are required)`,
    );
  }
  return {
    registeredName: store.registeredName ?? store.legalName,
    gstin: store.gstin,
    pan: store.pan,
    address: store.address,
    stateCode,
  };
}

/** Just the state code (place-of-supply maths), for call sites that need nothing else of the identity. */
export function sellerStateCode(store: { id: string; gstin: string | null; stateCode: string | null }): string {
  const stateCode = gstStateOf(store);
  if (!stateCode) {
    throw new AppError(409, ErrorCode.VerificationRequired, `Store ${store.id} has no verified state (needed for GST)`);
  }
  return stateCode;
}
