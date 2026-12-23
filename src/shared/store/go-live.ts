import type { db as Db } from '@/db/client.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { assertTermsAcceptedForGoLive } from '@/shared/terms.js';

/**
 * Everything that must be true before a store goes live (onboarding → active): its KYC is
 * approved, and the current legal documents are accepted. Every go-live path (first publish,
 * admin activation) calls this one function, so selling can never start on an unverified store.
 */
export async function assertCanGoLive(
  database: typeof Db,
  store: { id: string; verifiedAt: Date | null },
): Promise<void> {
  if (!store.verifiedAt) {
    throw new AppError(409, ErrorCode.VerificationRequired, 'Get your store verified before going live.');
  }
  await assertTermsAcceptedForGoLive(database, store.id);
}
