import { desc, eq, inArray } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import {
  consumerLoyalty,
  consumerWallets,
  consumers,
  loyaltyTransactions,
  platformConfig,
  walletTransactions,
} from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { gateMoneyAction } from '@/shared/approvals/gate.js';
import { recordAudit } from '@/shared/audit.js';
import { adminActor } from '@/shared/ledger/actor.js';
import { ADMIN_MONEY_CAPS, assertWithinCap } from '@/shared/ledger/cap.js';
import { applyLoyaltyDelta } from '@/shared/loyalty/apply-delta.js';
import { loadLoyaltyConfig } from '@/shared/loyalty/grant.js';
import { loyaltyStanding } from '@/shared/loyalty/tier.js';
import { applyWalletDelta } from '@/shared/wallet/apply-delta.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import type {
  ConsumerSearchQuery,
  LoyaltyAdjustBody,
  LoyaltyConfigUpdateSchema,
  WalletAdjustBody,
} from './loyalty.validators.js';

type Auth = AccessTokenPayload;

/**
 * Loyalty config keys the admin UI exposes for tuning. Other platform_config rows are
 * managed elsewhere (or not at all). We whitelist to avoid an "edit anything" hole.
 */
const LOYALTY_CONFIG_KEYS = [
  'loyalty_point_value_paise',
  'loyalty_earn_rate_bp',
  'min_redeemable_points',
  'max_redeem_fraction_bp',
  'welcome_points',
  'referrer_points',
  'referred_points',
  'quiz_completion_points',
  'daily_reward_table',
] as const;
type LoyaltyConfigKey = (typeof LOYALTY_CONFIG_KEYS)[number];

export async function getConfig() {
  const rows = await db.query.platformConfig.findMany({
    where: inArray(platformConfig.key, LOYALTY_CONFIG_KEYS as unknown as string[]),
  });
  const out: Record<string, { value: unknown; description: string | null; updatedAt: Date }> = {};
  for (const r of rows) {
    out[r.key] = {
      value: r.value,
      description: r.description,
      updatedAt: r.lastChangedAt,
    };
  }
  return ok(out);
}

export async function patchConfig(input: {
  auth: Auth;
  body: z.infer<typeof LoyaltyConfigUpdateSchema>;
}) {
  const { auth, body: updates } = input;
  const updated: string[] = [];
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};

  await db.transaction(async (tx) => {
    for (const [key, value] of Object.entries(updates)) {
      if (value === undefined) continue;
      if (!(LOYALTY_CONFIG_KEYS as readonly string[]).includes(key)) continue;
      const k = key as LoyaltyConfigKey;
      const existing = await tx.query.platformConfig.findFirst({
        where: eq(platformConfig.key, k),
      });
      before[k] = existing?.value ?? null;
      after[k] = value;
      if (existing) {
        await tx
          .update(platformConfig)
          .set({
            priorValue: existing.value,
            value,
            lastChangedAdminId: auth.sub,
            lastChangedAt: new Date(),
          })
          .where(eq(platformConfig.key, k));
      } else {
        await tx.insert(platformConfig).values({
          key: k,
          value,
          lastChangedAdminId: auth.sub,
        });
      }
      updated.push(k);
    }
    // The point value and the earn rate set what every balance is worth, so a change is on the record.
    if (updated.length > 0) {
      await recordAudit(
        { actor: auth, action: 'loyalty.config.update', resourceKind: 'platform_config', before, after },
        { tx },
      );
    }
  });

  return ok({ updated });
}

export async function searchConsumers(input: { query: z.infer<typeof ConsumerSearchQuery> }) {
  const { email, phone } = input.query;
  if (!email && !phone) {
    throw new AppError(422, ErrorCode.ValidationError, 'Provide email or phone');
  }
  const where = email ? eq(consumers.email, email) : eq(consumers.phone, phone!);
  const rows = await db.query.consumers.findMany({ where });
  return ok(
    rows.map((c) => ({
      id: c.id,
      email: c.email,
      phone: c.phone,
      name: c.name,
      status: c.status,
      signupAt: c.signupAt,
    })),
  );
}

export async function getWallet(id: string) {
  const wallet = await db.query.consumerWallets.findFirst({
    where: eq(consumerWallets.consumerId, id),
  });
  if (!wallet) {
    // No wallet yet — return a synthetic zero balance so the UI can still render.
    return ok({ wallet: null, transactions: [] });
  }
  const txns = await db.query.walletTransactions.findMany({
    where: eq(walletTransactions.walletId, wallet.id),
    orderBy: desc(walletTransactions.at),
    limit: 50,
  });
  return ok({ wallet, transactions: txns });
}

/**
 * An admin credit or debit on a consumer's wallet. One transaction: the movement (through the wallet
 * choke-point, keyed by the request's idempotency key), the cap, the maker-checker gate and the audit row.
 * A replay of the same key returns the movement already made and neither re-gates nor re-audits it.
 */
export async function adjustWallet(input: {
  id: string;
  body: z.infer<typeof WalletAdjustBody>;
  auth: Auth;
  requestId?: string;
}) {
  const { id, body, auth } = input;
  const result = await db.transaction(async (tx) => {
    const consumer = await tx.query.consumers.findFirst({ where: eq(consumers.id, id), columns: { id: true } });
    if (!consumer) throw new AppError(404, ErrorCode.NotFound, 'Consumer not found');
    await assertWithinCap(tx, ADMIN_MONEY_CAPS.walletAdjust, body.amountPaise, 'A wallet adjustment');

    const movement = await applyWalletDelta(tx, {
      consumerId: id,
      deltaPaise: body.amountPaise,
      kind: 'adjustment',
      actor: adminActor(auth.sub),
      idempotencyKey: `admin:${body.idempotencyKey}`,
      note: body.reason,
      insufficientMessage: 'Adjustment would drop the wallet balance below zero',
    });
    if (!movement) throw AppError.validation('Amount must be non-zero');
    if (!movement.replayed) {
      await gateMoneyAction(tx, {
        auth,
        action: 'wallet.adjust',
        resourceKind: 'consumer_wallet',
        resourceId: movement.walletId,
        approval: {
          kind: 'wallet_adjust',
          subjectId: id,
          payload: { consumerId: id, amountPaise: body.amountPaise, idempotencyKey: body.idempotencyKey },
          amountPaise: Math.abs(body.amountPaise),
          approvalId: body.approvalId,
          reason: body.reason,
        },
        after: { consumerId: id, amountPaise: body.amountPaise, balanceAfterPaise: movement.balanceAfterPaise },
        ...(input.requestId && { requestId: input.requestId }),
      });
    }
    return { walletId: movement.walletId, balancePaise: movement.balanceAfterPaise, replayed: movement.replayed };
  });
  return ok(result);
}

export async function getLoyalty(id: string) {
  const txns = await db.query.loyaltyTransactions.findMany({
    where: eq(loyaltyTransactions.consumerId, id),
    orderBy: desc(loyaltyTransactions.at),
    limit: 50,
  });
  // The balance is the projection the ledger is kept in step with, not "the latest of the 50 rows shown".
  const acct = await db.query.consumerLoyalty.findFirst({ where: eq(consumerLoyalty.consumerId, id) });
  const standing = await loyaltyStanding(db, id);
  return ok({
    balancePoints: acct?.balancePoints ?? 0,
    lifetimeEarned: standing.lifetimeEarnedPoints,
    tier: standing.tier,
    nextTier: standing.nextTier,
    pointsToNextTier: standing.pointsToNextTier,
    transactions: txns,
  });
}

export async function adjustLoyalty(input: {
  id: string;
  body: z.infer<typeof LoyaltyAdjustBody>;
  auth: Auth;
  requestId?: string;
}) {
  const { id, body, auth } = input;
  const result = await db.transaction(async (tx) => {
    const consumer = await tx.query.consumers.findFirst({ where: eq(consumers.id, id), columns: { id: true } });
    if (!consumer) throw new AppError(404, ErrorCode.NotFound, 'Consumer not found');
    // Points are gated by what they are worth, so the same thresholds mean the same money as for the wallet.
    const { pointValuePaise } = await loadLoyaltyConfig(tx);
    const valuePaise = Math.abs(body.points) * pointValuePaise;
    await assertWithinCap(tx, ADMIN_MONEY_CAPS.loyaltyAdjust, valuePaise, 'A points adjustment');

    const movement = await applyLoyaltyDelta(tx, {
      consumerId: id,
      points: body.points,
      kind: 'adjustment',
      actor: adminActor(auth.sub),
      idempotencyKey: `admin:${body.idempotencyKey}`,
      note: body.reason,
    });
    if (!movement.replayed) {
      await gateMoneyAction(tx, {
        auth,
        action: 'loyalty.adjust',
        resourceKind: 'consumer_loyalty',
        resourceId: id,
        approval: {
          kind: 'loyalty_adjust',
          subjectId: id,
          payload: { consumerId: id, points: body.points, idempotencyKey: body.idempotencyKey },
          amountPaise: valuePaise,
          approvalId: body.approvalId,
          reason: body.reason,
        },
        after: { consumerId: id, points: body.points, balanceAfter: movement.balanceAfter },
        ...(input.requestId && { requestId: input.requestId }),
      });
    }
    return { balancePoints: movement.balanceAfter, replayed: movement.replayed };
  });
  return ok(result);
}
