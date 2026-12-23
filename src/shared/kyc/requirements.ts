/** What a store must provide to be verified: admin-configured (settings), read per request. */
import { readSettings } from '@/shared/settings/registry.js';
import { VERIFICATION_SETTINGS } from '@/shared/settings/definitions.js';
import type { KycDocKind } from './doc-kinds.js';
import type { VerificationField } from './fields.js';

export type Requirements = {
  fields: VerificationField[];
  requiredDocs: KycDocKind[];
  optionalDocs: KycDocKind[];
  /** Approve a complete submission without a human review. */
  autoApprove: boolean;
};

export async function loadRequirements(): Promise<Requirements> {
  const s = await readSettings(VERIFICATION_SETTINGS);
  return {
    fields: s.requiredFields,
    requiredDocs: s.requiredDocs,
    optionalDocs: s.optionalDocs.filter((k) => !s.requiredDocs.includes(k)),
    autoApprove: s.autoApprove === 'when_complete',
  };
}

/** Renewal timing (days), from the same settings. */
export async function loadRenewalTiming() {
  const s = await readSettings(VERIFICATION_SETTINGS);
  return { dueDays: s.dueDays, graceDays: s.graceDays, cadenceDays: s.cadenceDays };
}
