/**
 * ClosetX as a legal entity: the seller on the commission invoices it issues to retailers, with its own
 * document numbers (the PLATFORM entity). Read from the environment; production refuses to boot without it
 * (config/production-readiness.ts), so a document can never carry a stand-in GSTIN.
 */
import { env } from '@/config/env.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';

export const PLATFORM_ENTITY_ID = 'PLATFORM';

export type PlatformEntity = {
  legalEntityId: typeof PLATFORM_ENTITY_ID;
  name: string;
  gstin: string;
  address: string;
  stateCode: string;
};

export function getPlatformEntity(): PlatformEntity {
  const { PLATFORM_LEGAL_NAME: name, PLATFORM_GSTIN: gstin, PLATFORM_ADDRESS: address, PLATFORM_STATE_CODE: stateCode } = env;
  if (!name || !gstin || !address || !stateCode) {
    throw new AppError(
      500,
      ErrorCode.InvalidState,
      'ClosetX legal identity is not configured (PLATFORM_LEGAL_NAME, PLATFORM_GSTIN, PLATFORM_ADDRESS, PLATFORM_STATE_CODE)',
    );
  }
  return { legalEntityId: PLATFORM_ENTITY_ID, name, gstin, address, stateCode };
}
