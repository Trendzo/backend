/**
 * The verification cycle state machine, in one place so no guard can drift from another.
 *
 *   pending ──submit──▶ submitted ──admin──▶ approved            (terminal; initial: store verified)
 *      ▲                    │   └─────────▶ rejected             (terminal; initial cycles only)
 *      │                    └─changes────▶ changes_requested ──retailer fixes the flagged
 *      │                                        items, submits again──▶ submitted
 *      └──(renewal) dueAt passes──▶ overdue ──submit──▶ submitted
 *                       └── gracePeriodEndsAt passes ──▶ store auto-paused
 *
 * `changes_requested` is a WORKING state, not a dead end: only what the admin flagged (fields
 * with a "needs change" review, documents that were rejected) is editable, everything else
 * stays as approved. `pending` is the retailer filling the cycle in (a draft).
 */
export type KycCycleStatus =
  | 'pending'
  | 'submitted'
  | 'approved'
  | 'rejected'
  | 'overdue'
  | 'changes_requested';
export type KycDocStatus = 'missing' | 'pending_review' | 'verified' | 'rejected';

/** Cycle states in which the retailer may edit and submit. */
const WRITABLE: ReadonlySet<string> = new Set<KycCycleStatus>(['pending', 'changes_requested', 'overdue']);

/** Cycle states in which the retailer may edit ANYTHING (not just what was flagged). */
const OPEN_EDIT: ReadonlySet<string> = new Set<KycCycleStatus>(['pending', 'overdue']);

/** Cycle states an admin may review/decide. Review only happens after submission. */
const DECIDABLE: ReadonlySet<string> = new Set<KycCycleStatus>(['submitted']);

/** Cycle states that still await the RETAILER (can go overdue, if a renewal). */
export const AWAITING_RETAILER_STATUSES = ['pending', 'changes_requested'] as const;

/** A cycle that has not reached a final decision. */
export const OPEN_CYCLE_STATUSES = ['pending', 'submitted', 'changes_requested', 'overdue'] as const;

/** May the retailer change this field now? Anything while drafting; only flagged fields after a review. */
export function isFieldEditable(
  cycle: { status: string; fieldReviews: Record<string, { status: string }> },
  field: string,
): boolean {
  if (OPEN_EDIT.has(cycle.status)) return true;
  return cycle.status === 'changes_requested' && cycle.fieldReviews[field]?.status === 'needs_change';
}

/** May the retailer replace this document now? Anything while drafting; only missing/rejected ones after a review. */
export function isDocumentEditable(cycleStatus: string, doc: { status: string } | undefined): boolean {
  if (OPEN_EDIT.has(cycleStatus)) return true;
  return cycleStatus === 'changes_requested' && (!doc || doc.status === 'rejected' || doc.status === 'missing');
}

export const isWritableCycle = (status: string) => WRITABLE.has(status);
export const isFreelyEditableCycle = (status: string) => OPEN_EDIT.has(status);
export const isDecidableCycle = (status: string) => DECIDABLE.has(status);

/**
 * A cycle may be submitted once every required document is uploaded and none is
 * still rejected. `verified` documents survive a resubmission: the retailer only
 * has to replace what actually failed.
 */
export function canSubmit(docs: { kind: string; status: string }[], requiredKinds: readonly string[]): boolean {
  const required = requiredKinds.every((kind) => {
    const doc = docs.find((d) => d.kind === kind);
    return !!doc && (doc.status === 'pending_review' || doc.status === 'verified');
  });
  return required && !docs.some((d) => d.status === 'rejected');
}

/** An approval requires every required document to be individually verified. */
export function allRequiredVerified(
  docs: { kind: string; status: string }[],
  requiredKinds: readonly string[],
): boolean {
  return requiredKinds.every((kind) => docs.find((d) => d.kind === kind)?.status === 'verified');
}
