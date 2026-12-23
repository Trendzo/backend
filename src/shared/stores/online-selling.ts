/**
 * Who may sell online. A composition-scheme dealer may not collect GST, and the online flow charges it on every
 * order, so such a store is counter-only: it cannot publish a listing and cannot be ordered from. Failing closed
 * here is the whole control; the counter machine issues its Bill of Supply instead (see pos-invoice.ts).
 */
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';

export const COMPOSITION_ONLINE_MESSAGE =
  'A composition-scheme store cannot sell online (it cannot charge GST). It can bill at the counter.';

export function isOnlineSellingAllowed(store: { gstScheme: 'regular' | 'composition' }): boolean {
  return store.gstScheme === 'regular';
}

export function assertOnlineSellingAllowed(store: { gstScheme: 'regular' | 'composition' }): void {
  if (!isOnlineSellingAllowed(store)) throw new AppError(409, ErrorCode.InvalidState, COMPOSITION_ONLINE_MESSAGE);
}
