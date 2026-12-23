import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { walletPayouts } from '@/db/schema/index.js';
import { gateMoneyAction } from '@/shared/approvals/gate.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { casStatus } from '@/shared/db/cas.js';
import { isUniqueViolation } from '@/shared/db/errors.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { normalizeUtr } from '@/shared/settlement/transition-payout.js';
import type { Tx } from '@/shared/db/executor.js';
import type {
  DisburseBody,
  EscheatBody,
  ListWalletPayoutsQuery,
  MarkFailedBody,
  MarkPaidBody,
} from './wallet.validators.js';

type Payout = typeof walletPayouts.$inferSelect;

function shapeWalletPayout(p: Payout & { consumer?: { email: string | null } | null }) {
  return {
    id: p.id,
    consumerId: p.consumerId,
    consumerEmail: p.consumer?.email ?? p.consumerId,
    balancePaise: p.balancePaise,
    closedAt: p.createdAt.toISOString(),
    claimWindowEndsAt: p.claimWindowEndsAt.toISOString(),
    status: p.status,
    bankAccountMasked: p.bankAccountRef ? `•••• ${p.bankAccountRef.slice(-4)}` : null,
    utr: p.utr,
    failureReason: p.failureReason,
    paidAt: p.disbursedAt ? p.disbursedAt.toISOString() : null,
  };
}

export async function listWalletPayouts(input: {
  query: z.infer<typeof ListWalletPayoutsQuery>;
}) {
  const rows = await db.query.walletPayouts.findMany({
    where: input.query.status ? eq(walletPayouts.status, input.query.status) : undefined,
    limit: input.query.limit,
    orderBy: (t, { desc }) => [desc(t.createdAt)],
    with: { consumer: true },
  });
  return ok(rows.map(shapeWalletPayout));
}

/** Lock the payout row for the rest of the transaction: two admins acting on one payout queue behind each other. */
async function lockPayout(tx: Tx, id: string): Promise<Payout> {
  const [p] = await tx.select().from(walletPayouts).where(eq(walletPayouts.id, id)).for('update');
  if (!p) throw new AppError(404, ErrorCode.NotFound, 'Wallet payout not found');
  return p;
}

const approvalFor = (p: Payout, action: string, extra: Record<string, unknown>, body: z.infer<typeof EscheatBody>) => ({
  kind: 'wallet_payout',
  subjectId: p.id,
  payload: { payoutId: p.id, action, balancePaise: p.balancePaise, ...extra },
  amountPaise: p.balancePaise,
  approvalId: body.approvalId,
  reason: body.reason,
});

export async function disburseWalletPayout(input: {
  id: string;
  body: z.infer<typeof DisburseBody>;
  auth: AccessTokenPayload;
  requestId?: string;
}) {
  const { id, body, auth } = input;
  const updated = await db.transaction(async (tx) => {
    const p = await lockPayout(tx, id);
    const moved = await casStatus(tx, walletPayouts, id, ['pending_claim', 'failed'], {
      status: 'awaiting_bank',
      bankAccountRef: body.bankAccountRef,
      failureReason: null,
    });
    await gateMoneyAction(tx, {
      auth,
      action: 'wallet_payout.disburse',
      resourceKind: 'wallet_payout',
      resourceId: id,
      approval: approvalFor(p, 'disburse', { bankAccountRef: body.bankAccountRef }, body),
      before: { status: p.status },
      after: { status: 'awaiting_bank', balancePaise: p.balancePaise },
      ...(input.requestId && { requestId: input.requestId }),
    });
    return moved;
  });
  return ok({ id, status: updated.status });
}

export async function markWalletPayoutPaid(input: {
  id: string;
  body: z.infer<typeof MarkPaidBody>;
  auth: AccessTokenPayload;
  requestId?: string;
}) {
  const utr = normalizeUtr(input.body.utr);
  try {
    await db.transaction(async (tx) => {
      const p = await lockPayout(tx, input.id);
      await casStatus(tx, walletPayouts, input.id, 'awaiting_bank', {
        status: 'paid',
        utr,
        disbursedAt: new Date(),
      });
      await gateMoneyAction(tx, {
        auth: input.auth,
        action: 'wallet_payout.paid',
        resourceKind: 'wallet_payout',
        resourceId: input.id,
        before: { status: p.status },
        after: { status: 'paid', utr, balancePaise: p.balancePaise },
        ...(input.requestId && { requestId: input.requestId }),
      });
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new AppError(409, ErrorCode.InvalidState, 'That bank reference was already used for another payout');
    }
    throw err;
  }
  return ok({ id: input.id, status: 'paid', utr });
}

export async function markWalletPayoutFailed(input: {
  id: string;
  body: z.infer<typeof MarkFailedBody>;
  auth: AccessTokenPayload;
  requestId?: string;
}) {
  await db.transaction(async (tx) => {
    const p = await lockPayout(tx, input.id);
    await casStatus(tx, walletPayouts, input.id, 'awaiting_bank', {
      status: 'failed',
      failureReason: input.body.reason,
    });
    await gateMoneyAction(tx, {
      auth: input.auth,
      action: 'wallet_payout.failed',
      resourceKind: 'wallet_payout',
      resourceId: input.id,
      before: { status: p.status },
      after: { status: 'failed', balancePaise: p.balancePaise },
      note: input.body.reason,
      ...(input.requestId && { requestId: input.requestId }),
    });
  });
  return ok({ id: input.id, status: 'failed' });
}

export async function escheatWalletPayout(input: {
  id: string;
  body: z.infer<typeof EscheatBody>;
  auth: AccessTokenPayload;
  requestId?: string;
}) {
  const { id, body, auth } = input;
  await db.transaction(async (tx) => {
    const p = await lockPayout(tx, id);
    if (p.claimWindowEndsAt > new Date()) {
      throw new AppError(
        409,
        ErrorCode.InvalidState,
        `The claim window is open until ${p.claimWindowEndsAt.toISOString().slice(0, 10)}; the balance cannot be escheated before then`,
      );
    }
    await casStatus(tx, walletPayouts, id, ['pending_claim', 'failed'], { status: 'escheated' });
    await gateMoneyAction(tx, {
      auth,
      action: 'wallet_payout.escheat',
      resourceKind: 'wallet_payout',
      resourceId: id,
      approval: approvalFor(p, 'escheat', {}, body),
      before: { status: p.status },
      after: { status: 'escheated', balancePaise: p.balancePaise },
      ...(input.requestId && { requestId: input.requestId }),
    });
  });
  return ok({ id, status: 'escheated' });
}
