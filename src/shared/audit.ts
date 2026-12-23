import { db } from '@/db/client.js';
import { auditLog } from '@/db/schema/index.js';
import type { Executor } from '@/shared/db/executor.js';
import { newId } from '@/shared/ids.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';

export interface AuditParams {
  actor: Pick<AccessTokenPayload, 'kind' | 'sub'>;
  action: string;
  resourceKind: string;
  resourceId?: string | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  impersonatedStoreId?: string | null;
  note?: string | null;
  requestId?: string | null;
}

/**
 * Write an audit row. Money actions pass `{ tx }` so the audit row commits or rolls back
 * WITH the change it describes — an out-of-transaction audit can record a change that
 * never happened, or miss one that did. Without `tx` it writes on its own connection.
 */
export async function recordAudit(
  params: AuditParams,
  opts: { tx?: Executor } = {},
): Promise<void> {
  const exec = opts.tx ?? db;
  await exec.insert(auditLog).values({
    id: newId('aud'),
    actorKind: params.actor.kind as 'admin' | 'retailer' | 'consumer' | 'delivery_agent' | 'system',
    actorId: params.actor.sub ?? null,
    action: params.action,
    resourceKind: params.resourceKind,
    resourceId: params.resourceId ?? null,
    before: params.before ?? null,
    after: params.after ?? null,
    impersonatedStoreId: params.impersonatedStoreId ?? null,
    note: params.note ?? null,
    requestId: params.requestId ?? null,
  });
}
