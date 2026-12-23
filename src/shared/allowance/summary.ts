import { sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { limitsFor } from './limits.js';
import type { AllowancePrincipal } from './principal.js';
import { LIFETIME_DAY, readCounter, storeScope, type AllowanceKind } from './quota.js';

const used = (storeId: string, kind: AllowanceKind) => readCounter(storeScope(storeId), LIFETIME_DAY, kind);

/** What a guest / unverified store has spent against its tier's limits (the app's meters and prompts). */
export async function allowanceSummary(who: AllowancePrincipal) {
  const [limits, products, mockups, chatTurns, voiceNotes, uploads] = await Promise.all([
    limitsFor(who.tier),
    db
      .execute(sql`SELECT count(*)::int AS n FROM product_listings WHERE store_id = ${who.storeId}`)
      .then((r) => Number((r.rows[0] as { n?: number } | undefined)?.n ?? 0)),
    used(who.storeId, 'mockup'),
    used(who.storeId, 'chat_turn'),
    used(who.storeId, 'voice'),
    used(who.storeId, 'upload'),
  ]);
  return {
    tier: who.tier,
    products: { used: products, limit: limits.maxProducts },
    mockups: { used: mockups, limit: limits.maxMockupRuns },
    chatTurns: { used: chatTurns, limit: limits.maxChatTurns },
    voiceNotes: { used: voiceNotes, limit: limits.maxVoiceNotes },
    uploads: { used: uploads, limit: limits.maxUploads },
  };
}
