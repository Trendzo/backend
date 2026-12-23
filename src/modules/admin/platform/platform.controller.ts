/**
 * Admin platform configuration: delegation modes and the retailer settings registry.
 */
import { eq, inArray, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { platformConfig } from '@/db/schema/index.js';
import { DELEGATION_MODE_DEFAULTS } from '@/db/seed/delegation-modes.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { readCounter, todayUtc } from '@/shared/allowance/quota.js';
import { SIGNUP_SETTINGS } from '@/shared/settings/definitions.js';
import { listSettings, readSettings, writeSettings } from '@/shared/settings/registry.js';
import type { ModeBody, SettingsPatchBody } from './platform.validators.js';

export async function getDelegationModes() {
  const rows = await db.query.platformConfig.findMany({
    where: inArray(
      platformConfig.key,
      Object.keys(DELEGATION_MODE_DEFAULTS).map((k) => `delegation_mode__${k}`),
    ),
  });
  const overrides = Object.fromEntries(rows.map((r) => [r.key, r.value as string]));
  const result = Object.entries(DELEGATION_MODE_DEFAULTS).map(([capability, defaultMode]) => ({
    capability,
    mode: overrides[`delegation_mode__${capability}`] ?? defaultMode,
    isDefault: !overrides[`delegation_mode__${capability}`],
  }));
  return ok(result);
}

export async function setDelegationMode(input: {
  capability: string;
  body: z.infer<typeof ModeBody>;
}) {
  const { capability } = input;
  if (!(capability in DELEGATION_MODE_DEFAULTS)) {
    throw new AppError(404, ErrorCode.NotFound, `Unknown capability: ${capability}`);
  }
  const key = `delegation_mode__${capability}`;
  const existing = await db.query.platformConfig.findFirst({
    where: eq(platformConfig.key, key),
  });
  if (existing) {
    await db
      .update(platformConfig)
      .set({ value: input.body.mode, priorValue: existing.value, lastChangedAt: new Date() })
      .where(eq(platformConfig.key, key));
  } else {
    await db
      .insert(platformConfig)
      .values({ key, value: input.body.mode, description: `Delegation mode for ${capability}` });
  }
  return ok({ capability, mode: input.body.mode });
}

// ===== Retailer settings (signup, verification, store defaults, accounts) =====

/** Every registered setting with its value, plus a usage snapshot so ops can see what the trial tiers cost. */
export async function getSettings() {
  const today = todayUtc();
  const stats = await db.execute(sql`
    SELECT
      (SELECT count(DISTINCT s.account_id)::int FROM retailer_device_sessions s
         JOIN retailer_accounts a ON a.id = s.account_id
         WHERE a.status = 'guest' AND s.revoked_at IS NULL AND s.last_seen_at > now() - interval '7 days') AS active_guests,
      (SELECT count(*)::int FROM product_listings l JOIN retailer_accounts a ON a.store_id = l.store_id
         WHERE a.status = 'guest') AS guest_drafts,
      (SELECT count(*)::int FROM retailer_stores s JOIN retailer_accounts a ON a.store_id = s.id AND a.sub_role = 'owner'
         WHERE a.status = 'active' AND s.verified_at IS NULL) AS unverified_stores,
      (SELECT count(*)::int FROM kyc_reverifications WHERE status = 'submitted') AS awaiting_review,
      (SELECT count(*)::int FROM retailer_device_sessions WHERE revoked_reason = 'claimed') AS claimed_via_login`);
  const row = (stats.rows[0] ?? {}) as Record<string, number>;
  const budgets = await readSettings(SIGNUP_SETTINGS);
  return ok({
    settings: await listSettings(),
    stats: {
      activeGuests: row.active_guests ?? 0,
      guestDrafts: row.guest_drafts ?? 0,
      unverifiedStores: row.unverified_stores ?? 0,
      awaitingReview: row.awaiting_review ?? 0,
      claimedViaLogin: row.claimed_via_login ?? 0,
      today: {
        mockupRuns: { used: await readCounter('global', today, 'mockup'), budget: budgets.dailyMockupBudget },
        chatTurns: { used: await readCounter('global', today, 'chat_turn'), budget: budgets.dailyChatTurnBudget },
      },
    },
  });
}

export async function patchSettings(input: { adminId: string; body: z.infer<typeof SettingsPatchBody> }) {
  await writeSettings(input.adminId, input.body);
  return getSettings();
}
