import { asc, desc, eq, gt, inArray, ne } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import {
  adminAccounts,
  platformConfig,
  retailerAccounts,
  retailerStores,
  tcsRates,
  tdsRates,
} from '@/db/schema/index.js';
import { ok } from '@/shared/http/envelope.js';
import { gateMoneyAction } from '@/shared/approvals/gate.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { newId } from '@/shared/ids.js';
import { readTcsRateBp } from '@/shared/money/tcs.js';
import { readTdsRule } from '@/shared/settlement/tds.js';
import { notifyStoreAccounts } from '@/shared/notify-store.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import type {
  FeeOverrideBody,
  FeesUpdateBody,
  PayoutCadenceOverrideBody,
} from './fees.validators.js';

type Auth = AccessTokenPayload;

const DELIVERY_METHODS = ['express', 'standard', 'pickup', 'try_and_buy'] as const;

const FEE_CONFIG_KEYS = [
  'base_delivery_fee_table',
  'surge_multiplier',
  'coupon_gst_mode',
] as const;

async function getConfigValue<T>(key: string, defaultValue: T): Promise<T> {
  const row = await db.query.platformConfig.findFirst({
    where: eq(platformConfig.key, key),
  });
  return row ? (row.value as T) : defaultValue;
}

const DEFAULT_PLATFORM_FEE_BP = 1500; // 15%
const DEFAULT_GST_RATE_BP = 1800; // 18%
const DEFAULT_SURGE_MULTIPLIER = 1.0;

export async function getFees() {
  const [baseDelivery, surgeMultiplierRaw, tcsRateBp, gstRateBp, defaultPlatformFeeBp, couponGstMode] =
    await Promise.all([
      getConfigValue<Record<string, number>>('base_delivery_fee_table', {
        express: 9900,
        standard: 4900,
        pickup: 0,
        try_and_buy: 9900,
      }),
      getConfigValue<number>('surge_multiplier', DEFAULT_SURGE_MULTIPLIER),
      readTcsRateBp(db),
      getConfigValue<number>('gst_rate_bp', DEFAULT_GST_RATE_BP),
      getConfigValue<number>('default_platform_fee_bp', DEFAULT_PLATFORM_FEE_BP),
      getConfigValue<'customer' | 'platform'>('coupon_gst_mode', 'platform'),
    ]);

  const perKmDelivery = await getConfigValue<Record<string, number>>(
    'per_km_delivery_fee_table',
    { express: 200, standard: 100, pickup: 0, try_and_buy: 200 },
  );

  const delivery = Object.fromEntries(
    DELIVERY_METHODS.map((m) => [
      m,
      { baseFeePaise: baseDelivery[m] ?? 0, perKmFeePaise: perKmDelivery[m] ?? 0 },
    ]),
  ) as Record<
    (typeof DELIVERY_METHODS)[number],
    { baseFeePaise: number; perKmFeePaise: number }
  >;

  // Edit-history metadata for the three tunable keys F1/F2/F4 cover.
  const cfgRows = await db.query.platformConfig.findMany({
    where: inArray(platformConfig.key, FEE_CONFIG_KEYS as unknown as string[]),
  });
  const adminIds = cfgRows
    .map((r) => r.lastChangedAdminId)
    .filter((id): id is string => Boolean(id));
  const admins = adminIds.length
    ? await db.query.adminAccounts.findMany({
        where: inArray(adminAccounts.id, adminIds),
      })
    : [];
  const adminEmailById = new Map(admins.map((a) => [a.id, a.email]));
  const lastChanged: Record<string, { at: string; by: string | null }> = {};
  for (const r of cfgRows) {
    lastChanged[r.key] = {
      at: r.lastChangedAt.toISOString(),
      by: r.lastChangedAdminId
        ? adminEmailById.get(r.lastChangedAdminId) ?? null
        : null,
    };
  }

  // The TCS schedule: when it last changed, and the rates still to start.
  const tcsRows = await db.select().from(tcsRates).orderBy(desc(tcsRates.createdAt)).limit(1);
  const tcsAdmin = tcsRows[0]?.createdByAdminId
    ? await db.query.adminAccounts.findFirst({ where: eq(adminAccounts.id, tcsRows[0].createdByAdminId) })
    : undefined;
  const tcsLatest = tcsRows[0] ? { at: tcsRows[0].createdAt.toISOString(), by: tcsAdmin?.email ?? null } : null;
  const tcsUpcoming = (await db.select().from(tcsRates).where(gt(tcsRates.effectiveFrom, new Date())).orderBy(asc(tcsRates.effectiveFrom))).map(
    (r) => ({ rateBp: r.rateBp, effectiveFrom: r.effectiveFrom.toISOString() }),
  );

  // TDS: the rule in force (null = switched off) and the ones still to start.
  const tdsCurrent = await readTdsRule(db);
  const tdsUpcoming = await db.select().from(tdsRates).where(gt(tdsRates.effectiveFrom, new Date())).orderBy(asc(tdsRates.effectiveFrom));
  const shapeTds = (r: typeof tdsRates.$inferSelect) => ({
    rateBp: r.rateBp,
    noPanRateBp: r.noPanRateBp,
    thresholdPaise: r.thresholdPaise,
    base: r.base,
    effectiveFrom: r.effectiveFrom.toISOString(),
  });

  // Per-retailer overrides: stores with platformFeeBp different from default
  const overrideStores = await db.query.retailerStores.findMany({
    where: ne(retailerStores.platformFeeBp, defaultPlatformFeeBp),
  });

  const overrides = await Promise.all(
    overrideStores.map(async (s) => {
      const account = await db.query.retailerAccounts.findFirst({
        where: eq(retailerAccounts.storeId, s.id),
      });
      return {
        retailerId: account?.id ?? s.id,
        retailerName: s.legalName,
        platformFeeBp: s.platformFeeBp,
        reason: 'Custom rate',
      };
    }),
  );

  return ok({
    defaultPlatformFeeBp,
    surgeMultiplier: surgeMultiplierRaw,
    gstRateBp,
    tcsRateBp,
    couponGstMode,
    intraStateSplit: { cgstBp: gstRateBp / 2, sgstBp: gstRateBp / 2 },
    interStateSplit: { igstBp: gstRateBp },
    delivery,
    platformFeeOverrides: overrides,
    lastChanged: { ...lastChanged, ...(tcsLatest ? { tcs_rate_bp: tcsLatest } : {}) },
    tcsUpcoming,
    tds: tdsCurrent ? shapeTds(tdsCurrent) : null,
    tdsUpcoming: tdsUpcoming.map(shapeTds),
  });
}

/**
 * A rate change moves every future payout, so it never takes the single-admin path: whatever
 * the threshold, a second admin must have approved this exact change.
 */
const ALWAYS_APPROVE_PAISE = Number.MAX_SAFE_INTEGER;

export async function updateFees(input: {
  auth: Auth;
  body: z.infer<typeof FeesUpdateBody>;
}) {
  const { auth, body } = input;
  const updated: string[] = [];
  const change = {
    ...(body.baseDeliveryFee && { baseDeliveryFee: body.baseDeliveryFee }),
    ...(body.surgeMultiplier !== undefined && { surgeMultiplier: body.surgeMultiplier }),
    ...(body.tcsRateBp !== undefined && { tcsRateBp: body.tcsRateBp, tcsEffectiveFrom: body.tcsEffectiveFrom }),
    ...(body.couponGstMode !== undefined && { couponGstMode: body.couponGstMode }),
    ...(body.tds && { tds: body.tds }),
  };

  await db.transaction(async (tx) => {
    const before: Record<string, unknown> = {};
    const updateKey = async (key: string, nextValue: unknown) => {
      const existing = await tx.query.platformConfig.findFirst({
        where: eq(platformConfig.key, key),
      });
      before[key] = existing?.value ?? null;
      if (existing) {
        await tx
          .update(platformConfig)
          .set({
            priorValue: existing.value,
            value: nextValue,
            lastChangedAdminId: auth.sub,
            lastChangedAt: new Date(),
          })
          .where(eq(platformConfig.key, key));
      } else {
        await tx.insert(platformConfig).values({
          key,
          value: nextValue,
          lastChangedAdminId: auth.sub,
        });
      }
      updated.push(key);
    };

    if (body.baseDeliveryFee) {
      const existing = await tx.query.platformConfig.findFirst({
        where: eq(platformConfig.key, 'base_delivery_fee_table'),
      });
      const current = (existing?.value as Record<string, number> | undefined) ?? {
        express: 9900,
        standard: 4900,
        pickup: 0,
        try_and_buy: 9900,
      };
      const merged = { ...current, ...body.baseDeliveryFee };
      await updateKey('base_delivery_fee_table', merged);
    }

    if (body.surgeMultiplier !== undefined) {
      await updateKey('surge_multiplier', body.surgeMultiplier);
    }
    if (body.tcsRateBp !== undefined) {
      if (!body.tcsEffectiveFrom) throw AppError.validation('tcsEffectiveFrom is required with tcsRateBp');
      const effectiveFrom = new Date(body.tcsEffectiveFrom);
      before.tcs_rate_bp = await readTcsRateBp(tx);
      try {
        await tx.insert(tcsRates).values({
          id: newId('tcsr'),
          rateBp: body.tcsRateBp,
          effectiveFrom,
          createdByAdminId: auth.sub,
          reason: body.reason ?? null,
        });
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          throw new AppError(409, ErrorCode.InvalidState, 'A TCS rate already starts at that moment');
        }
        throw err;
      }
      updated.push('tcs_rate_bp');
    }
    if (body.tds) {
      const { effectiveFrom, ...rule } = body.tds;
      before.tds = (await readTdsRule(tx)) ?? null;
      try {
        await tx.insert(tdsRates).values({
          id: newId('tdsr'),
          ...rule,
          effectiveFrom: new Date(effectiveFrom),
          createdByAdminId: auth.sub,
          reason: body.reason ?? null,
        });
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          throw new AppError(409, ErrorCode.InvalidState, 'A TDS rule already starts at that moment');
        }
        throw err;
      }
      updated.push('tds');
    }
    if (body.couponGstMode !== undefined) {
      await updateKey('coupon_gst_mode', body.couponGstMode);
    }
    if (updated.length === 0) throw AppError.validation('Nothing to update');

    await gateMoneyAction(tx, {
      auth,
      action: 'fees.update',
      resourceKind: 'platform_config',
      resourceId: updated.join(','),
      approval: {
        kind: 'fee_config',
        subjectId: 'platform',
        payload: change,
        amountPaise: ALWAYS_APPROVE_PAISE,
        approvalId: body.approvalId,
        reason: body.reason,
      },
      before,
      after: change,
    });
  });

  return ok({ updated });
}

export async function setRetailerFeeOverride(input: {
  id: string;
  auth: Auth;
  body: z.infer<typeof FeeOverrideBody>;
  requestId: string;
}) {
  const { id, auth, body, requestId } = input;
  const retailer = await db.query.retailerAccounts.findFirst({
    where: eq(retailerAccounts.id, id),
  });
  if (!retailer?.storeId) throw new Error('Store not found for retailer');

  const storeId = retailer.storeId;
  const store = await db.transaction(async (tx) => {
    const [prior] = await tx
      .select({ platformFeeBp: retailerStores.platformFeeBp })
      .from(retailerStores)
      .where(eq(retailerStores.id, storeId))
      .for('update');
    const [updatedStore] = await tx
      .update(retailerStores)
      .set({ platformFeeBp: body.platformFeeBp })
      .where(eq(retailerStores.id, storeId))
      .returning();
    await gateMoneyAction(tx, {
      auth,
      action: 'store.platform_fee_override',
      resourceKind: 'retailer_store',
      resourceId: storeId,
      approval: {
        kind: 'fee_override',
        subjectId: storeId,
        payload: { platformFeeBp: body.platformFeeBp },
        amountPaise: ALWAYS_APPROVE_PAISE,
        approvalId: body.approvalId,
        reason: body.reason,
      },
      before: { platformFeeBp: prior?.platformFeeBp ?? null },
      after: { platformFeeBp: body.platformFeeBp },
      note: body.reason,
      requestId,
    });
    return updatedStore;
  });

  // Best-effort retailer notification — failure must not block the admin action.
  await notifyStoreAccounts({
    storeId: retailer.storeId,
    kind: 'system',
    title: 'Platform fee updated',
    body: `Admin set platform fee to ${body.platformFeeBp}bp: ${body.reason}`,
    deepLink: '/retailer/billing',
  }).catch(() => undefined);

  return ok({ storeId, platformFeeBp: store!.platformFeeBp });
}

/** Per-retailer payout cadence override. Applies to the retailer's store. */
export async function setRetailerPayoutCadence(input: {
  id: string;
  auth: Auth;
  body: z.infer<typeof PayoutCadenceOverrideBody>;
  requestId: string;
}) {
  const { id, auth, body, requestId } = input;
  const retailer = await db.query.retailerAccounts.findFirst({
    where: eq(retailerAccounts.id, id),
  });
  if (!retailer?.storeId) throw new Error('Store not found for retailer');

  const storeId = retailer.storeId;
  const store = await db.transaction(async (tx) => {
    const [prior] = await tx
      .select({ payoutCadenceDays: retailerStores.payoutCadenceDays })
      .from(retailerStores)
      .where(eq(retailerStores.id, storeId))
      .for('update');
    const [updatedStore] = await tx
      .update(retailerStores)
      .set({ payoutCadenceDays: body.payoutCadenceDays })
      .where(eq(retailerStores.id, storeId))
      .returning();
    await gateMoneyAction(tx, {
      auth,
      action: 'store.payout_cadence_override',
      resourceKind: 'retailer_store',
      resourceId: storeId,
      before: { payoutCadenceDays: prior?.payoutCadenceDays ?? null },
      after: { payoutCadenceDays: body.payoutCadenceDays },
      note: body.reason,
      requestId,
    });
    return updatedStore;
  });

  // Best-effort retailer notification — failure must not block the admin action.
  await notifyStoreAccounts({
    storeId: retailer.storeId,
    kind: 'system',
    title: 'Payout schedule updated',
    body: `Admin set payout cadence to every ${body.payoutCadenceDays} days: ${body.reason}`,
    deepLink: '/retailer/payouts',
  }).catch(() => undefined);

  return ok({ storeId, payoutCadenceDays: store!.payoutCadenceDays });
}

export async function getDeliveryWindows() {
  const [radiusMap, surgeMultiplier, baseDelivery, perKmDelivery] = await Promise.all([
    getConfigValue<Record<string, number>>('serviceable_radius_meters', {
      express: 7000,
      standard: 25000,
      try_and_buy: 7000,
      pickup: 0,
    }),
    getConfigValue<number>('surge_multiplier', DEFAULT_SURGE_MULTIPLIER),
    getConfigValue<Record<string, number>>('base_delivery_fee_table', {
      express: 9900,
      standard: 4900,
      pickup: 0,
      try_and_buy: 9900,
    }),
    getConfigValue<Record<string, number>>('per_km_delivery_fee_table', {
      express: 200,
      standard: 100,
      pickup: 0,
      try_and_buy: 200,
    }),
  ]);

  const fees = Object.fromEntries(
    DELIVERY_METHODS.map((m) => [
      m,
      { baseFeePaise: baseDelivery[m] ?? 0, perKmFeePaise: perKmDelivery[m] ?? 0 },
    ]),
  );

  // serviceableRadiusKm: use express (tightest), in km
  const expressRadiusKm = (radiusMap['express'] ?? 7000) / 1000;

  return ok({ serviceableRadiusKm: expressRadiusKm, surgeMultiplier, fees });
}
