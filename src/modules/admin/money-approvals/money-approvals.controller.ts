import { desc, eq } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { moneyApprovals } from '@/db/schema/index.js';
import { decideApproval, type MoneyApproval } from '@/shared/approvals/approvals.js';
import { recordAudit } from '@/shared/audit.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { ok } from '@/shared/http/envelope.js';
import type { ListApprovalsQuery } from './money-approvals.validators.js';

const view = (r: MoneyApproval) => ({
  id: r.id,
  kind: r.kind,
  subjectId: r.subjectId,
  payload: r.payload,
  amountPaise: r.amountPaise,
  status: r.status,
  requestedBy: r.requestedBy,
  requestReason: r.requestReason,
  decidedBy: r.decidedBy,
  decisionNote: r.decisionNote,
  decidedAt: r.decidedAt?.toISOString() ?? null,
  expiresAt: r.expiresAt.toISOString(),
  consumedAt: r.consumedAt?.toISOString() ?? null,
  createdAt: r.createdAt.toISOString(),
});

export async function listApprovals(input: { query: z.infer<typeof ListApprovalsQuery> }) {
  const rows = await db
    .select()
    .from(moneyApprovals)
    .where(input.query.status ? eq(moneyApprovals.status, input.query.status) : undefined)
    .orderBy(desc(moneyApprovals.createdAt))
    .limit(input.query.limit);
  return ok(rows.map(view));
}

/** The decision and its audit row commit together. */
export async function decide(input: {
  id: string;
  decision: 'approved' | 'rejected';
  note?: string | undefined;
  auth: AccessTokenPayload;
}) {
  const row = await db.transaction(async (tx) => {
    const decided = await decideApproval(tx, {
      id: input.id,
      decision: input.decision,
      decidedBy: input.auth.sub,
      note: input.note,
    });
    await recordAudit(
      {
        actor: input.auth,
        action: `money_approval.${input.decision === 'approved' ? 'approve' : 'reject'}`,
        resourceKind: 'money_approval',
        resourceId: decided.id,
        after: { kind: decided.kind, subjectId: decided.subjectId, amountPaise: decided.amountPaise },
        note: input.note ?? null,
      },
      { tx },
    );
    return decided;
  });
  return ok(view(row));
}
