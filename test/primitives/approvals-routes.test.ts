import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db } from '@/db/client.js';
import { adminAccounts, auditLog, moneyApprovals } from '@/db/schema/index.js';
import { requestApproval } from '@/shared/approvals/approvals.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { newId } from '@/shared/ids.js';
import { auth, body } from '../helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
const ids = { maker: '', checker: '' };
const tokens = { maker: '', checker: '', support: '' };

async function makeAdmin(subRole: 'super_admin' | 'support') {
  const id = newId('adm');
  await db.insert(adminAccounts).values({ id, email: `${id}@routes.test`, passwordHash: 'x', subRole });
  return { id, token: signAccessToken({ sub: id, kind: 'admin', subRole }) };
}

beforeAll(async () => {
  app = buildApp();
  await app.ready();
  const maker = await makeAdmin('super_admin');
  const checker = await makeAdmin('super_admin');
  const support = await makeAdmin('support');
  ids.maker = maker.id;
  ids.checker = checker.id;
  tokens.maker = maker.token;
  tokens.checker = checker.token;
  tokens.support = support.token;
});
afterAll(async () => {
  await app.close();
});

const open = (subjectId: string) =>
  requestApproval(db, {
    kind: 't.route',
    subjectId,
    payload: { n: subjectId },
    amountPaise: 1_000,
    requestedBy: ids.maker,
    reason: 'route test',
  });

describe('admin money-approvals routes', () => {
  it('lists pending approvals for an admin with the permission', async () => {
    const a = await open('list-1');
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/money-approvals?status=pending',
      headers: auth(tokens.checker),
    });
    expect(res.statusCode).toBe(200);
    expect(body(res).data.map((r: { id: string }) => r.id)).toContain(a.id);
  });

  it('a second admin approves, and the decision is audited in the same transaction', async () => {
    const a = await open('approve-1');
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/money-approvals/${a.id}/approve`,
      headers: auth(tokens.checker),
      payload: { note: 'looks right' },
    });
    expect(res.statusCode).toBe(200);
    expect(body(res).data).toMatchObject({ status: 'approved', decidedBy: ids.checker });
    const audit = await db.select().from(auditLog).where(eq(auditLog.resourceId, a.id));
    expect(audit.map((r) => r.action)).toEqual(['money_approval.approve']);
  });

  it('the requester cannot approve their own request over HTTP (403) and nothing changes', async () => {
    const a = await open('self-1');
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/money-approvals/${a.id}/approve`,
      headers: auth(tokens.maker),
      payload: {},
    });
    expect(res.statusCode).toBe(403);
    const [row] = await db.select().from(moneyApprovals).where(eq(moneyApprovals.id, a.id));
    expect(row!.status).toBe('pending');
    expect(await db.select().from(auditLog).where(eq(auditLog.resourceId, a.id))).toHaveLength(0);
  });

  it('rejecting needs a note', async () => {
    const a = await open('reject-1');
    const bad = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/money-approvals/${a.id}/reject`,
      headers: auth(tokens.checker),
      payload: {},
    });
    expect(bad.statusCode).toBe(422);
    const good = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/money-approvals/${a.id}/reject`,
      headers: auth(tokens.checker),
      payload: { note: 'wrong store' },
    });
    expect(good.statusCode).toBe(200);
    expect(body(good).data.status).toBe('rejected');
  });

  it('a role without the permission is refused', async () => {
    const a = await open('perm-1');
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/money-approvals/${a.id}/approve`,
      headers: auth(tokens.support),
      payload: {},
    });
    expect(res.statusCode).toBe(403);
  });
});
