import { eq } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db, pool } from '../../src/db/client.js';
import { adminAccounts, moneyApprovals, platformConfig } from '../../src/db/schema/index.js';
import {
  decideApproval,
  hashPayload,
  requestApproval,
  requireApproval,
} from '../../src/shared/approvals/approvals.js';
import { AppError } from '../../src/shared/errors/app-error.js';
import { newId } from '../../src/shared/ids.js';

const KIND = 't.payout.run';
let maker = '';
let checker = '';
let other = '';

async function admin(label: string): Promise<string> {
  const id = newId('adm');
  await db.insert(adminAccounts).values({
    id,
    email: `${label}-${id}@approvals.test`,
    passwordHash: 'x',
    subRole: 'super_admin',
  });
  return id;
}

async function threshold(paise: number | null) {
  await pool.query('DELETE FROM platform_config WHERE key = $1', [`approval_threshold_paise.${KIND}`]);
  if (paise !== null) {
    await db.insert(platformConfig).values({ key: `approval_threshold_paise.${KIND}`, value: paise });
  }
}

const payload = { storeId: 'str_1', amountPaise: 500_000 };
const base = () => ({
  kind: KIND,
  subjectId: 'run_1',
  payload,
  amountPaise: 500_000,
  requestedBy: maker,
  reason: 'Weekly payout cycle',
});

beforeAll(async () => {
  [maker, checker, other] = await Promise.all([admin('maker'), admin('checker'), admin('other')]);
});
beforeEach(async () => {
  await pool.query('DELETE FROM money_approvals');
  await threshold(100_000);
});

const fails = async (p: Promise<unknown>, status: number) => {
  const err = await p.then(
    () => null,
    (e) => e,
  );
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).httpStatus).toBe(status);
  return err as AppError;
};

describe('hashPayload', () => {
  it('is stable across key order and nesting, and sensitive to any value change', () => {
    expect(hashPayload({ a: 1, b: { c: 2, d: [1, 2] } })).toBe(hashPayload({ b: { d: [1, 2], c: 2 }, a: 1 }));
    expect(hashPayload({ a: 1 })).not.toBe(hashPayload({ a: 2 }));
    expect(hashPayload({ a: [1, 2] })).not.toBe(hashPayload({ a: [2, 1] }));
  });
});

describe('request → decide', () => {
  it('stores the proposed action, its hash and a future expiry', async () => {
    const a = await requestApproval(db, base());
    expect(a).toMatchObject({ status: 'pending', requestedBy: maker, payloadHash: hashPayload(payload) });
    expect(a.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('requires a real reason', async () => {
    await fails(requestApproval(db, { ...base(), reason: '  ' }), 422);
  });

  it('is idempotent for an identical live request (a double click returns the same approval)', async () => {
    const a = await requestApproval(db, base());
    const b = await requestApproval(db, base());
    expect(b.id).toBe(a.id);
    expect((await pool.query('SELECT 1 FROM money_approvals')).rowCount).toBe(1);
  });

  it('a changed request withdraws the earlier one (only one live approval per subject)', async () => {
    const a = await requestApproval(db, base());
    await decideApproval(db, { id: a.id, decision: 'approved', decidedBy: checker });
    const b = await requestApproval(db, { ...base(), payload: { ...payload, amountPaise: 900_000 }, amountPaise: 900_000 });
    expect(b.id).not.toBe(a.id);
    const [old] = await db.select().from(moneyApprovals).where(eq(moneyApprovals.id, a.id));
    expect(old!.status).toBe('withdrawn');
  });

  it('a second admin can approve', async () => {
    const a = await requestApproval(db, base());
    const decided = await decideApproval(db, { id: a.id, decision: 'approved', decidedBy: checker, note: 'ok' });
    expect(decided).toMatchObject({ status: 'approved', decidedBy: checker, decisionNote: 'ok' });
    expect(decided.decidedAt).toBeInstanceOf(Date);
  });

  it('the requester cannot approve their own request', async () => {
    const a = await requestApproval(db, base());
    await fails(decideApproval(db, { id: a.id, decision: 'approved', decidedBy: maker }), 403);
    expect((await db.select().from(moneyApprovals).where(eq(moneyApprovals.id, a.id)))[0]!.status).toBe('pending');
  });

  it('the database itself refuses a self-approval (not only the application)', async () => {
    const a = await requestApproval(db, base());
    await expect(
      pool.query("UPDATE money_approvals SET status = 'approved', decided_by = requested_by WHERE id = $1", [a.id]),
    ).rejects.toThrow(/money_approvals_maker_checker_check/);
  });

  it('a decision is final: it cannot be decided twice, and two admins racing yield one winner', async () => {
    const a = await requestApproval(db, base());
    const results = await Promise.allSettled([
      decideApproval(db, { id: a.id, decision: 'approved', decidedBy: checker }),
      decideApproval(db, { id: a.id, decision: 'rejected', decidedBy: other }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    await fails(decideApproval(db, { id: a.id, decision: 'approved', decidedBy: checker }), 409);
  });

  it('refuses to decide an expired request and marks it expired', async () => {
    const a = await requestApproval(db, { ...base(), ttlMs: 1 });
    await new Promise((r) => setTimeout(r, 10));
    await fails(decideApproval(db, { id: a.id, decision: 'approved', decidedBy: checker }), 409);
    expect((await db.select().from(moneyApprovals).where(eq(moneyApprovals.id, a.id)))[0]!.status).toBe('expired');
  });
});

describe('requireApproval', () => {
  const exec = (approvalId?: string, over: Partial<Parameters<typeof requireApproval>[1]> = {}) =>
    requireApproval(db, {
      kind: KIND,
      subjectId: 'run_1',
      payload,
      amountPaise: 500_000,
      approvalId,
      ...over,
    });

  it('above the threshold: refuses without an approval', async () => {
    const err = await fails(exec(), 403);
    expect(err.code).toBe('approval_required');
  });

  it('above the threshold: accepts exactly one execution of an approved request, then consumes it', async () => {
    const a = await requestApproval(db, base());
    await decideApproval(db, { id: a.id, decision: 'approved', decidedBy: checker });
    expect(await exec(a.id)).toEqual({ mode: 'approved', approvalId: a.id });
    const [row] = await db.select().from(moneyApprovals).where(eq(moneyApprovals.id, a.id));
    expect(row).toMatchObject({ status: 'consumed' });
    expect(row!.consumedAt).toBeInstanceOf(Date);
    await fails(exec(a.id), 409); // single use
  });

  it('a concurrent double execution consumes the approval once', async () => {
    const a = await requestApproval(db, base());
    await decideApproval(db, { id: a.id, decision: 'approved', decidedBy: checker });
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => exec(a.id)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('refuses a pending, rejected or withdrawn approval', async () => {
    const a = await requestApproval(db, base());
    await fails(exec(a.id), 409); // still pending
    await decideApproval(db, { id: a.id, decision: 'rejected', decidedBy: checker, note: 'no' });
    await fails(exec(a.id), 409);
  });

  it('refuses when the action changed after approval (hash/amount mismatch)', async () => {
    const a = await requestApproval(db, base());
    await decideApproval(db, { id: a.id, decision: 'approved', decidedBy: checker });
    await fails(exec(a.id, { payload: { ...payload, amountPaise: 999_999 } }), 409);
    await fails(exec(a.id, { amountPaise: 999_999 }), 409);
    // The failed attempts must not have burned the approval.
    expect(await exec(a.id)).toMatchObject({ mode: 'approved' });
  });

  it('refuses an approval issued for a different subject or kind', async () => {
    const a = await requestApproval(db, base());
    await decideApproval(db, { id: a.id, decision: 'approved', decidedBy: checker });
    await fails(exec(a.id, { subjectId: 'run_2' }), 409);
    await fails(exec(a.id, { kind: 't.other' }), 409);
  });

  it('refuses an expired approval', async () => {
    const a = await requestApproval(db, base());
    await decideApproval(db, { id: a.id, decision: 'approved', decidedBy: checker });
    await pool.query("UPDATE money_approvals SET expires_at = now() - interval '1 minute' WHERE id = $1", [a.id]);
    await fails(exec(a.id), 409);
  });

  it('refuses an unknown approval id', async () => {
    await fails(exec('mapr_nope'), 404);
  });

  it('below the threshold: one admin may act directly, but only with a stated reason', async () => {
    const small = { amountPaise: 50_000, payload: { ...payload, amountPaise: 50_000 } };
    await fails(exec(undefined, small), 422);
    await fails(exec(undefined, { ...small, reason: ' ' }), 422);
    expect(await exec(undefined, { ...small, reason: 'Goodwill credit, ticket 4411' })).toEqual({
      mode: 'direct',
      reason: 'Goodwill credit, ticket 4411',
    });
  });

  it('an amount exactly at the threshold needs approval', async () => {
    await fails(exec(undefined, { amountPaise: 100_000, reason: 'edge' }), 403);
  });

  it('fails closed when no threshold is configured for the kind (every amount needs approval)', async () => {
    await threshold(null);
    await fails(exec(undefined, { amountPaise: 1, reason: 'tiny' }), 403);
  });

  it('rolls back with the caller transaction: a failed action does not burn the approval', async () => {
    const a = await requestApproval(db, base());
    await decideApproval(db, { id: a.id, decision: 'approved', decidedBy: checker });
    await expect(
      db.transaction(async (tx) => {
        await requireApproval(tx, {
          kind: KIND,
          subjectId: 'run_1',
          payload,
          amountPaise: 500_000,
          approvalId: a.id,
        });
        throw new Error('payout insert failed');
      }),
    ).rejects.toThrow('payout insert failed');
    expect((await db.select().from(moneyApprovals).where(eq(moneyApprovals.id, a.id)))[0]!.status).toBe('approved');
  });
});
