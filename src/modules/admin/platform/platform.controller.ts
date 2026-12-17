/**
 * Admin platform configuration: delegation modes.
 */
import { eq, inArray, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { platformConfig } from '@/db/schema/index.js';
import { DELEGATION_MODE_DEFAULTS } from '@/db/seed/delegation-modes.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import type { GuestModeBody, ModeBody } from './platform.validators.js';
import { GUEST_CONFIG_KEYS, loadGuestConfig } from '@/shared/guest/config.js';
import { readCounter, todayUtc } from '@/shared/guest/quota.js';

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

// ===== Guest mode (retailer app try-before-signup) =====

/** Current knobs plus a usage snapshot, so ops can see what guest mode is costing. */
export async function getGuestMode() {
  const config = await loadGuestConfig();
  const today = todayUtc();
  const stats = await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM guest_sessions WHERE claimed_at IS NULL AND last_seen_at > now() - interval '7 days') AS active_guests,
      (SELECT count(*)::int FROM product_listings l JOIN guest_sessions g ON g.store_id = l.store_id WHERE g.claimed_at IS NULL) AS guest_drafts,
      (SELECT count(*)::int FROM guest_sessions WHERE application_id IS NOT NULL AND claimed_at IS NULL) AS linked_applications,
      (SELECT count(*)::int FROM guest_sessions WHERE claimed_via = 'application') AS claimed_via_application,
      (SELECT count(*)::int FROM guest_sessions WHERE claimed_via = 'login') AS claimed_via_login`);
  const row = (stats.rows[0] ?? {}) as Record<string, number>;
  return ok({
    config,
    stats: {
      activeGuests: row.active_guests ?? 0,
      guestDrafts: row.guest_drafts ?? 0,
      linkedApplications: row.linked_applications ?? 0,
      claimedViaApplication: row.claimed_via_application ?? 0,
      claimedViaLogin: row.claimed_via_login ?? 0,
      today: {
        mockupRuns: { used: await readCounter('global', today, 'mockup'), budget: config.dailyMockupBudget },
        chatTurns: { used: await readCounter('global', today, 'chat_turn'), budget: config.dailyChatTurnBudget },
      },
    },
  });
}

export async function setGuestMode(input: { adminId: string; body: z.infer<typeof GuestModeBody> }) {
  const entries = Object.entries(input.body) as Array<[keyof typeof GUEST_CONFIG_KEYS, number | boolean]>;
  for (const [field, value] of entries) {
    const key = GUEST_CONFIG_KEYS[field];
    const existing = await db.query.platformConfig.findFirst({ where: eq(platformConfig.key, key) });
    if (existing) {
      await db
        .update(platformConfig)
        .set({
          value,
          priorValue: existing.value,
          lastChangedAdminId: input.adminId,
          lastChangedAt: new Date(),
        })
        .where(eq(platformConfig.key, key));
    } else {
      await db
        .insert(platformConfig)
        .values({ key, value, description: `Guest mode: ${field}`, lastChangedAdminId: input.adminId });
    }
  }
  return getGuestMode();
}
