/**
 * Retailer profile: /me snapshot + store create + store profile patch.
 */
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import {
  changeRequests,
  productListings,
  retailerAccounts,
  retailerStores,
  retailerTermsAcceptances,
} from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { tierOf } from '@/shared/allowance/tiers.js';
import { allowanceSummary } from '@/shared/allowance/summary.js';
import { verificationSummary } from '@/shared/kyc/summary.js';
import {
  currentLegalDoc,
  hasAcceptedCurrentLegalDoc,
  LEGAL_DOC_LABELS,
  type LegalDocKind,
} from '@/shared/terms.js';
import type { PatchProfileBody } from './profile.validators.js';

type Auth = AccessTokenPayload;

async function loadRetailer(retailerId: string) {
  const retailer = await db.query.retailerAccounts.findFirst({
    where: eq(retailerAccounts.id, retailerId),
  });
  if (!retailer) throw AppError.unauthorized('Retailer account no longer exists');
  return retailer;
}

export async function getMe(input: { auth: Auth }) {
  const retailer = await loadRetailer(input.auth.sub);
  const store = retailer.storeId
    ? await db.query.retailerStores.findFirst({ where: eq(retailerStores.id, retailer.storeId) })
    : null;
  // Legal acceptance is INDEPENDENT of the store lifecycle: any store that hasn't
  // accepted the current version of a document is `pending`, whatever its status.
  // A version bump therefore re-flags every store until it re-accepts. Same rule
  // for both documents (T&C and Privacy Policy).
  const termsAccepted = store ? await hasAcceptedCurrentLegalDoc(db, store.id, 'terms') : true;
  const termsAcceptanceRequired = store ? !termsAccepted : false;
  const ct = await currentLegalDoc(db, 'terms');
  const privacyAccepted = store ? await hasAcceptedCurrentLegalDoc(db, store.id, 'privacy') : true;
  const privacyAcceptanceRequired = store ? !privacyAccepted : false;
  const cp = await currentLegalDoc(db, 'privacy');

  // Surface any in-flight account-lifecycle request so the app can show
  // "closure pending" / "reopen pending" instead of a stale action button.
  const pendingLifecycle = store
    ? await db.query.changeRequests.findFirst({
        where: and(
          eq(changeRequests.storeId, store.id),
          eq(changeRequests.status, 'pending'),
          inArray(changeRequests.field, ['account_deletion', 'account_reopen']),
        ),
        orderBy: desc(changeRequests.submittedAt),
        columns: { field: true },
      })
    : null;
  const pendingAccountRequest =
    (pendingLifecycle?.field as 'account_deletion' | 'account_reopen' | undefined) ?? null;

  // The tier (guest / unverified / verified) is derived from the data, never stored.
  const tier = tierOf(retailer, store);
  const [verification, allowance] = await Promise.all([
    store ? verificationSummary(db, store) : null,
    tier !== 'verified' && store ? allowanceSummary({ accountId: retailer.id, storeId: store.id, tier }) : null,
  ]);

  return ok({
    tier,
    verification,
    allowance,
    termsAcceptanceRequired,
    privacyAcceptanceRequired,
    pendingAccountRequest,
    termsStatus: (store ? (termsAccepted ? 'accepted' : 'pending') : 'accepted') as
      | 'accepted'
      | 'pending',
    privacyStatus: (store ? (privacyAccepted ? 'accepted' : 'pending') : 'accepted') as
      | 'accepted'
      | 'pending',
    currentTermsVersion: ct.version,
    currentPrivacyVersion: cp.version,
    retailer: {
      id: retailer.id,
      email: retailer.email,
      legalName: retailer.legalName,
      phone: retailer.phone,
      subRole: retailer.subRole,
      status: retailer.status,
      suspendReason: retailer.suspendReason,
    },
    store: store
      ? {
          id: store.id,
          legalName: store.legalName,
          registeredName: store.registeredName,
          gstin: store.gstin,
          gstScheme: store.gstScheme,
          gstFilingFrequency: store.gstFilingFrequency,
          address: store.address,
          pincode: store.pincode,
          stateCode: store.stateCode,
          lat: store.lat,
          lng: store.lng,
          status: store.status,
          verifiedAt: store.verifiedAt?.toISOString() ?? null,
          platformFeeBp: store.platformFeeBp,
          payoutCadenceDays: store.payoutCadenceDays,
          posBillingEnabled: store.posBillingEnabled,
          // Retailer self-serve online/offline toggle. `orderPauseUntil` in the
          // future = offline (auto-reopens at that instant); null/past = online.
          orderPauseUntil:
            store.orderPauseUntil && store.orderPauseUntil > new Date()
              ? store.orderPauseUntil.toISOString()
              : null,
          // Retailer "auto-accept orders" switch (accepted by the platform on dispatch).
          autoAcceptOrders: store.autoAcceptOrders,
          suspendReason: store.suspendReason,
          pauseReason: store.pauseReason,
          contactPhone: store.contactPhone ?? null,
          managerName: store.managerName ?? null,
          galleryImageUrls: store.galleryImageUrls ?? [],
        }
      : null,
  });
}

export async function patchStoreProfile(input: {
  auth: Auth;
  body: z.infer<typeof PatchProfileBody>;
}) {
  const retailer = await loadRetailer(input.auth.sub);
  if (!retailer.storeId) {
    throw new AppError(404, ErrorCode.NotFound, 'No store found for this account');
  }
  const patch: Partial<typeof retailerStores.$inferInsert> = {};
  if (input.body.location !== undefined) {
    // A verified address is reviewed data: changing it goes through a change request.
    const store = await db.query.retailerStores.findFirst({
      where: eq(retailerStores.id, retailer.storeId),
      columns: { verifiedAt: true },
    });
    if (store?.verifiedAt) {
      throw new AppError(409, ErrorCode.VerificationLocked, 'Your address is verified. Submit a change request to update it.');
    }
    const loc = input.body.location;
    patch.address = loc.address;
    patch.lat = loc.lat;
    patch.lng = loc.lng;
    patch.pincode = loc.pincode ?? null;
    patch.stateCode = loc.stateCode ?? null;
  }
  if (input.body.contactPhone !== undefined) patch.contactPhone = input.body.contactPhone ?? null;
  if (input.body.managerName !== undefined) patch.managerName = input.body.managerName ?? null;
  if (input.body.galleryImageUrls !== undefined) {
    patch.galleryImageUrls = input.body.galleryImageUrls ?? null;
  }
  if (input.body.gstFilingFrequency !== undefined) patch.gstFilingFrequency = input.body.gstFilingFrequency;
  if (input.body.gstScheme !== undefined) {
    // Moving to composition would leave live online listings that can no longer be sold: refuse until
    // they are taken down, instead of letting the store keep taking orders it cannot invoice.
    if (input.body.gstScheme === 'composition') {
      const [live] = await db
        .select({ id: productListings.id })
        .from(productListings)
        .where(and(eq(productListings.storeId, retailer.storeId), eq(productListings.status, 'active')))
        .limit(1);
      if (live) {
        throw new AppError(
          409,
          ErrorCode.InvalidState,
          'Take down your online listings before switching to the composition scheme: composition stores bill at the counter only.',
        );
      }
    }
    patch.gstScheme = input.body.gstScheme;
  }
  if (Object.keys(patch).length === 0) {
    throw new AppError(400, ErrorCode.ValidationError, 'No fields to update');
  }
  await db.update(retailerStores).set(patch).where(eq(retailerStores.id, retailer.storeId));
  return ok({ success: true });
}

// Account closure is no longer a destructive single-click delete. The owner/manager
// files an `account_deletion` change request (POST /retailer/account/close-request),
// an admin approves it, and the store is SUSPENDED + accounts marked `closed` —
// reversibly, records intact — so the retailer can later reopen. See
// modules/retailer/compliance and modules/admin/compliance.

/** Current Retailer T&C (current admin version + short text) + whether this store accepted it. */
export async function getTerms(input: { auth: Auth; kind?: LegalDocKind }) {
  const kind: LegalDocKind = input.kind ?? 'terms';
  const retailer = await loadRetailer(input.auth.sub);
  const ct = await currentLegalDoc(db, kind);
  let acceptedAt: Date | null = null;
  if (retailer.storeId) {
    const row = await db.query.retailerTermsAcceptances.findFirst({
      where: and(
        eq(retailerTermsAcceptances.storeId, retailer.storeId),
        eq(retailerTermsAcceptances.docKind, kind),
        eq(retailerTermsAcceptances.termsVersion, ct.version),
        eq(retailerTermsAcceptances.decision, 'accepted'),
      ),
      columns: { acceptedAt: true },
    });
    acceptedAt = row?.acceptedAt ?? null;
  }
  return ok({
    version: ct.version,
    label: ct.label,
    shortText: ct.shortText,
    acceptedAt: acceptedAt ? acceptedAt.toISOString() : null,
  });
}

/** Record a decision (accept/decline) on the current version of one legal document (audited with IP + UA). */
async function recordTermsDecision(
  auth: Auth,
  kind: LegalDocKind,
  version: string,
  decision: 'accepted' | 'declined',
  ip: string | null,
  userAgent: string | null,
) {
  const retailer = await loadRetailer(auth.sub);
  if (!retailer.storeId) {
    throw new AppError(404, ErrorCode.NotFound, 'No store found for this account');
  }
  const ct = await currentLegalDoc(db, kind);
  if (version !== ct.version) {
    throw new AppError(
      409,
      ErrorCode.InvalidState,
      `The ${LEGAL_DOC_LABELS[kind]} has changed — reload and review the current version.`,
    );
  }
  await db
    .insert(retailerTermsAcceptances)
    .values({
      id: newId(IdPrefix.TermsAcceptance),
      storeId: retailer.storeId,
      acceptedByAccountId: retailer.id,
      docKind: kind,
      termsVersion: ct.version,
      decision,
      ipAddress: ip,
      userAgent,
    })
    // Only ACCEPTS are constrained one-per-(store,version); declines append freely.
    .onConflictDoNothing();
  return ct.version;
}

export async function acceptTerms(input: {
  auth: Auth;
  body: { version: string };
  ip: string | null;
  userAgent: string | null;
  kind?: LegalDocKind;
}) {
  const version = await recordTermsDecision(
    input.auth,
    input.kind ?? 'terms',
    input.body.version,
    'accepted',
    input.ip,
    input.userAgent,
  );
  return ok({ version, decision: 'accepted' });
}

/** Retailer declines the document — recorded for audit. The client then logs the user out. */
export async function declineTerms(input: {
  auth: Auth;
  body: { version: string };
  ip: string | null;
  userAgent: string | null;
  kind?: LegalDocKind;
}) {
  const version = await recordTermsDecision(
    input.auth,
    input.kind ?? 'terms',
    input.body.version,
    'declined',
    input.ip,
    input.userAgent,
  );
  return ok({ version, decision: 'declined' });
}
