import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db } from '../../src/db/client.js';
import { auditLog } from '../../src/db/schema/index.js';
import { recordAudit } from '../../src/shared/audit.js';

const actor = { kind: 'admin' as const, sub: 'adm_audit_tx_test' };

describe('recordAudit inside the caller transaction', () => {
  it('commits with the business change', async () => {
    const resourceId = `res_${Date.now()}_commit`;
    await db.transaction(async (tx) => {
      await recordAudit({ actor, action: 'test.commit', resourceKind: 'test', resourceId }, { tx });
    });
    const rows = await db.select().from(auditLog).where(eq(auditLog.resourceId, resourceId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'test.commit', actorId: actor.sub });
  });

  it('rolls back with the business change (no audit row for a change that never happened)', async () => {
    const resourceId = `res_${Date.now()}_rollback`;
    await expect(
      db.transaction(async (tx) => {
        await recordAudit({ actor, action: 'test.rollback', resourceKind: 'test', resourceId }, { tx });
        throw new Error('business step failed');
      }),
    ).rejects.toThrow('business step failed');
    const rows = await db.select().from(auditLog).where(eq(auditLog.resourceId, resourceId));
    expect(rows).toHaveLength(0);
  });

  it('still works standalone (existing call sites are unchanged)', async () => {
    const resourceId = `res_${Date.now()}_plain`;
    await recordAudit({ actor, action: 'test.plain', resourceKind: 'test', resourceId });
    const rows = await db.select().from(auditLog).where(eq(auditLog.resourceId, resourceId));
    expect(rows).toHaveLength(1);
  });
});
