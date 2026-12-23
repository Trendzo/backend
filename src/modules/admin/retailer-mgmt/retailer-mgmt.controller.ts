/**
 * Admin retailer-management: create, edit, ban, unban (admin acting on behalf).
 */
import { and, eq, ne } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import {
  changeRequests,
  retailerAccounts,
  retailerStores,
} from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { hashPassword } from '@/shared/auth/password.js';
import { applyVerificationDetails } from '@/shared/kyc/decide.js';
import { createRetailerWorkspace } from '@/shared/store/workspace.js';
import { compact } from '@/shared/object.js';
import { recordAudit } from '@/shared/audit.js';
import {
  reinstateRetailerCascade,
  terminateRetailerCascade,
} from '@/shared/lifecycle/retailer-cascade.js';
import { notify } from '@/shared/notify.js';
import { notifyStoreAccounts } from '@/shared/notify-store.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import type {
  OptionalReasonBody,
  PosBillingBody,
  ReasonBody,
  RetailerCreateBody,
  RetailerEditBody,
} from './retailer-mgmt.validators.js';

type Auth = AccessTokenPayload;

async function loadRetailerOr404(retailerId: string) {
  const retailer = await db.query.retailerAccounts.findFirst({
    where: eq(retailerAccounts.id, retailerId),
  });
  if (!retailer) throw new AppError(404, ErrorCode.NotFound, 'Retailer not found');
  return retailer;
}

export async function createRetailer(input: {
  auth: Auth;
  body: z.infer<typeof RetailerCreateBody>;
  requestId: string;
}) {
  const { auth, body } = input;

  const existing = await db.query.retailerAccounts.findFirst({
    where: eq(retailerAccounts.email, body.ownerEmail),
  });
  if (existing) {
    throw new AppError(409, ErrorCode.InvalidState, 'An account with this email already exists');
  }

  const passwordHash = await hashPassword(body.password);

  // Admin provisioning hands over a COMPLETE, already-checked identity, so the store is created
  // through the same workspace path as a signup and then verified in the same transaction:
  // the admin's entry stands in for the retailer's submission and the reviewer's approval.
  const { accountId: retailerId, storeId } = await db.transaction(async (tx) => {
    const created = await createRetailerWorkspace(tx, {
      status: 'active',
      storeName: body.store.storeName,
      phone: body.ownerPhone,
      email: body.ownerEmail,
      passwordHash,
      ownerName: body.legalName,
      platformFeeBp: body.store.platformFeeBp,
    });
    await tx
      .update(retailerStores)
      .set({
        openingHours: body.store.openingHours ?? null,
        // Seed the store's own contact so it is an independent, separately-editable copy.
        contactPhone: body.ownerPhone,
        payoutCadenceDays: body.store.payoutCadenceDays,
        status: 'active',
      })
      .where(eq(retailerStores.id, created.storeId));
    await applyVerificationDetails(
      tx,
      created.storeId,
      {
        registered_name: body.legalName,
        owner_name: body.legalName,
        email: body.ownerEmail,
        gstin: body.gstin,
        ...(body.pan ? { pan: body.pan } : {}),
        address: {
          line: body.store.address,
          pincode: body.store.pincode,
          stateCode: body.store.stateCode,
          lat: body.store.lat,
          lng: body.store.lng,
        },
        ...(body.bank
          ? { bank: { accountHolder: body.bank.legalName, accountNumber: body.bank.accountNumber, ifsc: body.bank.ifsc } }
          : {}),
      },
      { verify: true },
    );
    return created;
  });

  await recordAudit({
    actor: auth,
    action: 'retailer.create',
    resourceKind: 'retailer_account',
    resourceId: retailerId,
    after: { email: body.ownerEmail, storeId, storeName: body.store.storeName },
    requestId: input.requestId,
  });
  await notify({
    recipientKind: 'retailer',
    recipientId: retailerId,
    kind: 'system',
    title: 'Welcome to ClosetX',
    body: `Your account was provisioned by ClosetX admin. Sign in with ${body.ownerEmail}.`,
    deepLink: '/retailer/dashboard',
  });

  return ok({
    retailerId,
    storeId,
    email: body.ownerEmail,
    message: 'Retailer + store provisioned. Credentials emailed (logged in dev).',
  });
}

export async function getRetailer(input: { id: string }) {
  const retailer = await loadRetailerOr404(input.id);
  const { passwordHash: _ph, ...safe } = retailer;

  // Surface the store's POS-billing state + whether the retailer has an open activation
  // request, so the admin retailer-detail page can render the toggle without a second call.
  let posBillingEnabled = false;
  let posActivationPending = false;
  let storeVerifiedAt: Date | null = null;
  let storeGstin: string | null = null;
  if (retailer.storeId) {
    const store = await db.query.retailerStores.findFirst({
      where: eq(retailerStores.id, retailer.storeId),
    });
    posBillingEnabled = store?.posBillingEnabled ?? false;
    storeVerifiedAt = store?.verifiedAt ?? null;
    storeGstin = store?.gstin ?? null;
    const pending = await db.query.changeRequests.findFirst({
      where: and(
        eq(changeRequests.storeId, retailer.storeId),
        eq(changeRequests.field, 'pos_billing_activation'),
        eq(changeRequests.status, 'pending'),
      ),
    });
    posActivationPending = Boolean(pending);
  }

  return ok({ ...safe, posBillingEnabled, posActivationPending, storeVerifiedAt, storeGstin });
}

/**
 * Admin flips a store's POS-billing opt-in on/off. Mirrors `setRetailerFeeOverride`
 * (admin/fees): resolve retailer→store, update the column, audit, best-effort notify the
 * store's accounts. Enabling also auto-resolves any open `pos_billing_activation` request so
 * the change-request queue doesn't keep a now-moot pending item (see plan Phase 2 race).
 */
export async function setPosBilling(input: {
  auth: Auth;
  id: string;
  body: z.infer<typeof PosBillingBody>;
  requestId: string;
}) {
  const { auth, body, requestId } = input;
  const retailer = await loadRetailerOr404(input.id);
  if (!retailer.storeId) {
    throw new AppError(409, ErrorCode.InvalidState, 'Retailer has no store yet');
  }
  const storeId = retailer.storeId;

  const priorStore = await db.query.retailerStores.findFirst({
    where: eq(retailerStores.id, storeId),
  });
  const priorEnabled = priorStore?.posBillingEnabled ?? false;

  await db.transaction(async (tx) => {
    await tx
      .update(retailerStores)
      .set({ posBillingEnabled: body.enabled })
      .where(eq(retailerStores.id, storeId));
    if (body.enabled) {
      // Close any open activation request — enabling directly satisfies it.
      await tx
        .update(changeRequests)
        .set({
          status: 'approved',
          decidedAt: new Date(),
          decidedByAccountId: auth.sub,
          decisionNote: 'Auto-approved: admin enabled POS billing directly.',
        })
        .where(
          and(
            eq(changeRequests.storeId, storeId),
            eq(changeRequests.field, 'pos_billing_activation'),
            eq(changeRequests.status, 'pending'),
          ),
        );
    }
  });

  await recordAudit({
    actor: auth,
    action: 'store.pos_billing_toggle',
    resourceKind: 'retailer_store',
    resourceId: storeId,
    before: { posBillingEnabled: priorEnabled },
    after: { posBillingEnabled: body.enabled },
    note: body.reason ?? null,
    requestId,
  });

  // Best-effort retailer notification — failure must not block the admin action.
  await notifyStoreAccounts({
    storeId,
    kind: 'system',
    title: body.enabled ? 'POS billing enabled' : 'POS billing disabled',
    body: body.enabled
      ? 'The offline POS / counter-billing surface is now available in your dashboard.'
      : `POS billing was turned off for your store.${body.reason ? ` Reason: ${body.reason}` : ''}`,
    deepLink: body.enabled ? '/retailer/pos' : '/retailer/store/status',
  }).catch(() => undefined);

  return ok({ storeId, posBillingEnabled: body.enabled });
}

export async function editRetailer(input: {
  auth: Auth;
  id: string;
  body: z.infer<typeof RetailerEditBody>;
  requestId: string;
}) {
  const retailer = await loadRetailerOr404(input.id);

  // Email + phone are unique per account (phone via the `retailer_accounts_phone_idx`
  // index added in 0038). Guard here so a collision returns a clean 409 instead of a
  // raw DB unique-violation 500. `body.phone` is already E.164-normalised by the validator.
  if (input.body.email && input.body.email !== retailer.email) {
    const clash = await db.query.retailerAccounts.findFirst({
      where: and(eq(retailerAccounts.email, input.body.email), ne(retailerAccounts.id, retailer.id)),
    });
    if (clash) throw new AppError(409, ErrorCode.InvalidState, 'Another account already uses this email');
  }
  if (input.body.phone && input.body.phone !== retailer.phone) {
    const clash = await db.query.retailerAccounts.findFirst({
      where: and(eq(retailerAccounts.phone, input.body.phone), ne(retailerAccounts.id, retailer.id)),
    });
    if (clash) throw new AppError(409, ErrorCode.InvalidState, 'Another account already uses this phone');
  }

  const before = {
    legalName: retailer.legalName,
    phone: retailer.phone,
    email: retailer.email,
    subRole: retailer.subRole,
  };
  const [updated] = await db
    .update(retailerAccounts)
    .set(compact(input.body))
    .where(eq(retailerAccounts.id, retailer.id))
    .returning();
  await recordAudit({
    actor: input.auth,
    action: 'retailer.update',
    resourceKind: 'retailer_account',
    resourceId: retailer.id,
    before,
    after: compact(input.body) as Record<string, unknown>,
    requestId: input.requestId,
  });
  await notify({
    recipientKind: 'retailer',
    recipientId: retailer.id,
    kind: 'system',
    title: 'Account profile updated by admin',
    body: 'An admin updated your account details. Review your profile.',
    deepLink: '/retailer/store',
  });
  const { passwordHash: _ph, ...safe } = updated!;
  return ok(safe);
}

export async function banRetailer(input: {
  auth: Auth;
  id: string;
  body: z.infer<typeof ReasonBody>;
  requestId: string;
}) {
  const retailer = await loadRetailerOr404(input.id);
  const before = { status: retailer.status };
  await terminateRetailerCascade(db, retailer.id, {
    reason: input.body.reason,
    actorId: input.auth.sub,
  });
  await recordAudit({
    actor: input.auth,
    action: 'retailer.ban',
    resourceKind: 'retailer_account',
    resourceId: retailer.id,
    before,
    after: { status: 'terminated' },
    note: input.body.reason,
    requestId: input.requestId,
  });
  await notify({
    recipientKind: 'retailer',
    recipientId: retailer.id,
    kind: 'system',
    title: 'Account banned',
    body: `Your ClosetX account has been permanently banned. Reason: ${input.body.reason}`,
  });
  return ok({ id: retailer.id, banned: true });
}

export async function unbanRetailer(input: {
  auth: Auth;
  id: string;
  body: z.infer<typeof OptionalReasonBody>;
  requestId: string;
}) {
  const retailer = await loadRetailerOr404(input.id);
  await reinstateRetailerCascade(db, retailer.id);
  const body = input.body as { reason?: string };
  await recordAudit({
    actor: input.auth,
    action: 'retailer.unban',
    resourceKind: 'retailer_account',
    resourceId: retailer.id,
    after: { status: 'active' },
    note: body.reason ?? null,
    requestId: input.requestId,
  });
  await notify({
    recipientKind: 'retailer',
    recipientId: retailer.id,
    kind: 'system',
    title: 'Account reinstated',
    body: 'Your ClosetX account ban has been lifted. You can sign in again.',
    deepLink: '/retailer/dashboard',
  });
  return ok({ id: retailer.id, banned: false });
}
