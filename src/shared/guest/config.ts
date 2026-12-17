/**
 * Guest-mode knobs, read from platform_config (edited in the admin portal -> Platform rules
 * -> Feature controls -> Guest mode). Defaults mirror the migration seed so a missing row
 * behaves the same as a seeded one.
 */
import { inArray } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { platformConfig } from '@/db/schema/index.js';

export type GuestConfig = {
  enabled: boolean;
  maxProducts: number;
  maxMockupRuns: number;
  maxChatTurns: number;
  maxVoiceNotes: number;
  maxUploads: number;
  mintsPerIpPerDay: number;
  dailyMockupBudget: number;
  dailyChatTurnBudget: number;
  retentionDays: number;
};

/** platform_config key for each field - the single mapping admin read/write and loader share. */
export const GUEST_CONFIG_KEYS: Record<keyof GuestConfig, string> = {
  enabled: 'guest_mode_enabled',
  maxProducts: 'guest_max_products',
  maxMockupRuns: 'guest_max_mockup_runs',
  maxChatTurns: 'guest_max_chat_turns',
  maxVoiceNotes: 'guest_max_voice_notes',
  maxUploads: 'guest_max_uploads',
  mintsPerIpPerDay: 'guest_mints_per_ip_per_day',
  dailyMockupBudget: 'guest_daily_mockup_budget',
  dailyChatTurnBudget: 'guest_daily_chat_turn_budget',
  retentionDays: 'guest_retention_days',
};

export const GUEST_DEFAULTS: GuestConfig = {
  enabled: true,
  maxProducts: 5,
  maxMockupRuns: 5,
  maxChatTurns: 60,
  maxVoiceNotes: 20,
  maxUploads: 100,
  mintsPerIpPerDay: 10,
  dailyMockupBudget: 300,
  dailyChatTurnBudget: 3000,
  retentionDays: 30,
};

export async function loadGuestConfig(): Promise<GuestConfig> {
  const rows = await db.query.platformConfig.findMany({
    where: inArray(platformConfig.key, Object.values(GUEST_CONFIG_KEYS)),
  });
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const out: Record<string, unknown> = { ...GUEST_DEFAULTS };
  for (const [field, key] of Object.entries(GUEST_CONFIG_KEYS)) {
    const v = byKey.get(key);
    if (field === 'enabled') {
      if (typeof v === 'boolean') out[field] = v;
    } else if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      out[field] = Math.floor(v);
    }
  }
  return out as GuestConfig;
}
