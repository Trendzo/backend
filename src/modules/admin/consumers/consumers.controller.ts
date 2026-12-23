/**
 * Admin consumer management + test consumer minting.
 */
import { and, desc, eq, ilike, isNull, or } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import {
  addresses,
  consumerFlags,
  consumers,
  giftCards,
} from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { gateMoneyAction } from '@/shared/approvals/gate.js';
import { recordAudit } from '@/shared/audit.js';
import { isUniqueViolation } from '@/shared/db/errors.js';
import { ADMIN_MONEY_CAPS, assertWithinCap } from '@/shared/ledger/cap.js';
import { hashPassword } from '@/shared/auth/password.js';
import { banConsumerFromSurface, liftBan, listBans } from '@/shared/consumers/ban-surface.js';
import { notifyAllAdmins } from '@/shared/notify-admins.js';
import { closeConsumerWithRetention } from '@/shared/consumers/close-consumer.js';
import { buildConsumerProfile } from '@/shared/consumers/consumer-profile.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { insertConsumer } from '@/shared/referrals/code.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import type {
  CloseBody,
  CreateBanBody,
  CreateConsumerBody,
  CreateFlagBody,
  FlagsQuery,
  IssueGiftCardBody,
  LiftBanBody,
  ListBansQuery,
  ListQuery,
  ResolveFlagBody,
  SuspendBody,
  UnsuspendBody,
} from './consumers.validators.js';

type Auth = AccessTokenPayload;

function safeConsumer(c: typeof consumers.$inferSelect) {
  const { passwordHash: _ph, ...rest } = c;
  return rest;
}

export async function listConsumers(input: { query: z.infer<typeof ListQuery> }) {
  const { q, status, limit, offset } = input.query;
  const filters = [];
  if (q) {
    const needle = `%${q}%`;
    filters.push(
      or(
        ilike(consumers.name, needle),
        ilike(consumers.email, needle),
        ilike(consumers.phone, needle),
      )!,
    );
  }
  if (status) filters.push(eq(consumers.status, status));
  const where = filters.length === 0 ? undefined : filters.length === 1 ? filters[0] : and(...filters);

  const rows = await db.query.consumers.findMany({
    ...(where && { where }),
    orderBy: desc(consumers.signupAt),
    limit,
    offset,
  });
  return ok(rows.map(safeConsumer));
}

export async function getConsumer(input: { id: string }) {
  const consumer = await db.query.consumers.findFirst({ where: eq(consumers.id, input.id) });
  if (!consumer) throw new AppError(404, ErrorCode.NotFound, 'Consumer not found');
  return ok(safeConsumer(consumer));
}

export async function getConsumerProfile(input: { id: string }) {
  const profile = await buildConsumerProfile(input.id);
  if (!profile) throw new AppError(404, ErrorCode.NotFound, 'Consumer not found');
  return ok(profile);
}

export async function getConsumerAddresses(input: { id: string }) {
  const consumer = await db.query.consumers.findFirst({ where: eq(consumers.id, input.id) });
  if (!consumer) throw new AppError(404, ErrorCode.NotFound, 'Consumer not found');
  const rows = await db.query.addresses.findMany({
    where: eq(addresses.consumerId, input.id),
    orderBy: desc(addresses.isDefault),
  });
  return ok(rows);
}

export async function suspendConsumer(input: {
  id: string;
  body: z.infer<typeof SuspendBody>;
  log: FastifyBaseLogger;
}) {
  const consumer = await db.query.consumers.findFirst({ where: eq(consumers.id, input.id) });
  if (!consumer) throw new AppError(404, ErrorCode.NotFound, 'Consumer not found');
  if (consumer.status !== 'active') {
    throw new AppError(
      409,
      ErrorCode.InvalidState,
      `Cannot suspend consumer in '${consumer.status}' status`,
    );
  }
  const [updated] = await db
    .update(consumers)
    .set({ status: 'suspended' })
    .where(eq(consumers.id, consumer.id))
    .returning();
  input.log.info({ consumerId: consumer.id, reason: input.body.reason }, 'consumer suspended');
  return ok(safeConsumer(updated!));
}

export async function unsuspendConsumer(input: {
  id: string;
  body: z.infer<typeof UnsuspendBody>;
  log: FastifyBaseLogger;
}) {
  const consumer = await db.query.consumers.findFirst({ where: eq(consumers.id, input.id) });
  if (!consumer) throw new AppError(404, ErrorCode.NotFound, 'Consumer not found');
  if (consumer.status !== 'suspended') {
    throw new AppError(
      409,
      ErrorCode.InvalidState,
      `Consumer is not suspended (current status: '${consumer.status}')`,
    );
  }
  const [updated] = await db
    .update(consumers)
    .set({ status: 'active' })
    .where(eq(consumers.id, consumer.id))
    .returning();
  const body = input.body as { reason?: string } | undefined;
  input.log.info({ consumerId: consumer.id, reason: body?.reason }, 'consumer unsuspended');
  return ok(safeConsumer(updated!));
}

export async function closeConsumer(input: {
  id: string;
  body: z.infer<typeof CloseBody>;
  log: FastifyBaseLogger;
  auth: Auth;
}) {
  const result = await closeConsumerWithRetention({
    consumerId: input.id,
    reason: input.body.reason,
    adminId: input.auth.sub,
  });
  input.log.info(
    { consumerId: input.id, reason: input.body.reason, deletionRequestId: result.deletionRequestId },
    'consumer account closed',
  );
  return ok(result);
}

export async function getConsumerGiftCards(input: { id: string }) {
  const cards = await db.query.giftCards.findMany({
    where: eq(giftCards.consumerId, input.id),
    orderBy: desc(giftCards.createdAt),
  });
  const totalPaise = cards.reduce((sum, c) => sum + c.balancePaise, 0);
  return ok({
    totalPaise,
    cards: cards.map((c) => ({
      id: c.id,
      code: c.code,
      balancePaise: c.balancePaise,
      expiresOn: c.expiresOn,
    })),
  });
}

function genGiftCardCode(): string {
  return ('GC' + newId(IdPrefix.GiftCard).slice(3, 13)).toUpperCase();
}

/**
 * Issue a gift card to a consumer. Code is caller-supplied or auto-generated. One transaction: the card,
 * the cap, the maker-checker gate and the audit row. The request's `idempotencyKey` is stored on the card,
 * so a retried request returns the card already issued instead of minting a second one.
 */
export async function issueGiftCard(input: {
  id: string;
  auth: Auth;
  body: z.infer<typeof IssueGiftCardBody>;
  requestId?: string;
}) {
  const { id, auth, body } = input;
  const shape = (c: typeof giftCards.$inferSelect, replayed: boolean) =>
    ok({
      id: c.id,
      consumerId: c.consumerId,
      code: c.code,
      balancePaise: c.balancePaise,
      expiresOn: c.expiresOn,
      replayed,
    });

  const existing = await db.query.giftCards.findFirst({ where: eq(giftCards.issueKey, body.idempotencyKey) });
  if (existing) {
    // The key names one request: the same consumer and amount is a replay, anything else is a mistake.
    if (existing.consumerId !== id || existing.initialPaise !== body.balancePaise) {
      throw new AppError(409, ErrorCode.IdempotencyConflict, 'This key was already used for a different gift card');
    }
    return shape(existing, true);
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    // Normalize to uppercase so redemption (also uppercased) is case-insensitive end-to-end.
    const code = (body.code ?? genGiftCardCode()).trim().toUpperCase();
    try {
      const created = await db.transaction(async (tx) => {
        const consumer = await tx.query.consumers.findFirst({ where: eq(consumers.id, id), columns: { id: true } });
        if (!consumer) throw new AppError(404, ErrorCode.NotFound, 'Consumer not found');
        await assertWithinCap(tx, ADMIN_MONEY_CAPS.giftCard, body.balancePaise, 'A gift card');
        const [card] = await tx
          .insert(giftCards)
          .values({
            id: newId(IdPrefix.GiftCard),
            consumerId: id,
            code,
            balancePaise: body.balancePaise,
            initialPaise: body.balancePaise,
            expiresOn: body.expiresOn,
            issuedBy: auth.sub,
            issueKey: body.idempotencyKey,
          })
          .returning();
        await gateMoneyAction(tx, {
          auth,
          action: 'gift_card.issue',
          resourceKind: 'gift_card',
          resourceId: card!.id,
          approval: {
            kind: 'gift_card_issue',
            subjectId: id,
            payload: { consumerId: id, balancePaise: body.balancePaise, expiresOn: body.expiresOn, idempotencyKey: body.idempotencyKey },
            amountPaise: body.balancePaise,
            approvalId: body.approvalId,
            reason: body.reason,
          },
          after: { consumerId: id, balancePaise: body.balancePaise, expiresOn: body.expiresOn },
          ...(input.requestId && { requestId: input.requestId }),
        });
        return card!;
      });
      return shape(created, false);
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // Two requests with one key raced: the other won, so return its card.
      const winner = await db.query.giftCards.findFirst({ where: eq(giftCards.issueKey, body.idempotencyKey) });
      if (winner) return shape(winner, true);
      // Caller-supplied code already taken — not retryable. Generated codes retry.
      if (body.code) {
        throw new AppError(409, ErrorCode.GiftCardInvalid, 'Gift card code already exists');
      }
    }
  }
  throw new AppError(503, ErrorCode.InternalError, 'Could not allocate a unique gift card code');
}

export async function listFlags(input: { id: string; query: z.infer<typeof FlagsQuery> }) {
  const conds = [eq(consumerFlags.consumerId, input.id)];
  if (!input.query.includeResolved) conds.push(isNull(consumerFlags.resolvedAt));
  const rows = await db
    .select()
    .from(consumerFlags)
    .where(and(...conds))
    .orderBy(desc(consumerFlags.createdAt));
  return ok(rows);
}

export async function createFlag(input: {
  auth: Auth;
  id: string;
  body: z.infer<typeof CreateFlagBody>;
  requestId: string;
}) {
  const c = await db.query.consumers.findFirst({ where: eq(consumers.id, input.id) });
  if (!c) throw new AppError(404, ErrorCode.NotFound, 'Consumer not found');

  const id = newId(IdPrefix.ConsumerFlag);
  const created = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(consumerFlags)
      .values({
        id,
        consumerId: input.id,
        kind: input.body.kind,
        reason: input.body.reason,
        createdByAdminId: input.auth.sub,
      })
      .returning();
    await recordAudit(
      {
        actor: input.auth,
        action: 'consumer.flag',
        resourceKind: 'consumer',
        resourceId: input.id,
        after: { flagId: id, kind: input.body.kind, reason: input.body.reason },
        note: input.body.reason,
        requestId: input.requestId,
      },
      { tx },
    );
    return row;
  });
  await notifyAllAdmins({
    kind: 'compliance',
    title: 'Consumer flag raised',
    body: `${input.body.kind}: ${input.body.reason}`,
    deepLink: `/admin/consumers/${input.id}`,
    payload: { consumerId: input.id, flagId: id, kind: input.body.kind },
  });
  return ok(created);
}

export async function resolveFlag(input: {
  auth: Auth;
  id: string;
  flagId: string;
  body: z.infer<typeof ResolveFlagBody>;
  requestId: string;
}) {
  const flag = await db.query.consumerFlags.findFirst({
    where: and(eq(consumerFlags.id, input.flagId), eq(consumerFlags.consumerId, input.id)),
  });
  if (!flag) throw new AppError(404, ErrorCode.NotFound, 'Flag not found');
  if (flag.resolvedAt) {
    throw new AppError(409, ErrorCode.InvalidState, 'Flag already resolved');
  }
  const note = input.body?.note ?? null;
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(consumerFlags)
      .set({
        resolvedAt: new Date(),
        resolvedByAdminId: input.auth.sub,
        resolvedNote: note,
      })
      .where(and(eq(consumerFlags.id, input.flagId), isNull(consumerFlags.resolvedAt)))
      .returning();
    if (!row) throw new AppError(409, ErrorCode.InvalidState, 'Flag already resolved');
    await recordAudit(
      {
        actor: input.auth,
        action: 'consumer.flag_resolved',
        resourceKind: 'consumer',
        resourceId: input.id,
        after: { flagId: input.flagId },
        note,
        requestId: input.requestId,
      },
      { tx },
    );
    return row;
  });
  return ok(updated);
}

export async function createBan(input: {
  id: string;
  body: z.infer<typeof CreateBanBody>;
  auth: Auth;
}) {
  const ban = await banConsumerFromSurface({
    consumerId: input.id,
    surface: input.body.surface,
    reason: input.body.reason,
    adminId: input.auth.sub,
  });
  return ok(ban);
}

export async function liftBanCtrl(input: {
  id: string;
  banId: string;
  body: z.infer<typeof LiftBanBody>;
  auth: Auth;
}) {
  const ban = await liftBan({
    banId: input.banId,
    reason: input.body.reason,
    adminId: input.auth.sub,
  });
  return ok(ban);
}

export async function listConsumerBans(input: { id: string; query: z.infer<typeof ListBansQuery> }) {
  const bans = await listBans({ consumerId: input.id, includeLifted: !!input.query.includeLifted });
  return ok(bans);
}

export async function createConsumer(input: {
  body: z.infer<typeof CreateConsumerBody>;
  auth: Auth;
  requestId: string;
}) {
  const { body } = input;
  // Duplicate email/phone check.
  const clashEmail = await db.query.consumers.findFirst({
    where: eq(consumers.email, body.email),
    columns: { id: true },
  });
  if (clashEmail) {
    throw new AppError(409, ErrorCode.EmailAlreadyTaken, 'Email already in use');
  }
  const clashPhone = await db.query.consumers.findFirst({
    where: eq(consumers.phone, body.phone),
    columns: { id: true },
  });
  if (clashPhone) {
    throw new AppError(409, ErrorCode.InvalidState, 'Phone already in use');
  }
  const id = newId(IdPrefix.Consumer);
  const passwordHash = await hashPassword(body.password ?? 'ChangeMe!1');
  await db.transaction(async (tx) => {
    await insertConsumer(tx, {
      id,
      email: body.email,
      phone: body.phone,
      name: body.name,
      passwordHash,
      genderPreference: body.genderPreference ?? null,
    });
    await recordAudit(
      {
        actor: input.auth,
        action: 'consumer.create',
        resourceKind: 'consumer',
        resourceId: id,
        after: { email: body.email, phone: body.phone, name: body.name },
        requestId: input.requestId,
      },
      { tx },
    );
  });
  return ok({ id, email: body.email, phone: body.phone, name: body.name });
}
