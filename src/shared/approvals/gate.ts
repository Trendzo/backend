/**
 * The one way an admin money action passes its controls: maker-checker (a second admin above the
 * threshold, a stated reason below it) and an audit row — both written through the caller's
 * transaction, so the approval is consumed and the audit committed only if the action is.
 */
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { recordAudit } from '@/shared/audit.js';
import type { Executor } from '@/shared/db/executor.js';
import { requireApproval } from './approvals.js';

export type GateInput = {
  auth: Pick<AccessTokenPayload, 'kind' | 'sub'>;
  /** Audit action, e.g. `payout.initiate`. */
  action: string;
  resourceKind: string;
  resourceId?: string | null;
  /** Omit for actions that are audited but need no second admin. */
  approval?: {
    kind: string;
    subjectId: string;
    payload: Record<string, unknown>;
    amountPaise: number;
    approvalId?: string | undefined;
    reason?: string | undefined;
  };
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  note?: string | null | undefined;
  requestId?: string | undefined;
};

export async function gateMoneyAction(tx: Executor, input: GateInput): Promise<void> {
  const outcome = input.approval
    ? await requireApproval(tx, { ...input.approval, requestedBy: input.auth.sub })
    : null;
  await recordAudit(
    {
      actor: input.auth,
      action: input.action,
      resourceKind: input.resourceKind,
      resourceId: input.resourceId ?? null,
      before: input.before ?? null,
      after: { ...(input.after ?? {}), ...(outcome ? { approval: outcome } : {}) },
      note: input.note ?? input.approval?.reason ?? null,
      ...(input.requestId && { requestId: input.requestId }),
    },
    { tx },
  );
}
