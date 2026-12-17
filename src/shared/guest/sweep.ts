/**
 * Delete abandoned guest workspaces. Eligible = unclaimed, idle past `guest_retention_days`,
 * and NOT linked to a pending signup application (that guest is still waiting for approval).
 * Also prunes old per-day quota counters (lifetime counters are keyed to 1970 and go with
 * their guest).
 */
import { sql } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { loadGuestConfig } from './config.js';

export async function sweepGuestWorkspaces(db: typeof Db): Promise<{ workspaces: number }> {
  const cfg = await loadGuestConfig();
  const cutoff = new Date(Date.now() - cfg.retentionDays * 86_400_000);

  const stale = await db.execute(sql`
    SELECT g.id, g.account_id, g.store_id FROM guest_sessions g
    WHERE g.claimed_at IS NULL AND g.last_seen_at < ${cutoff}
      AND NOT EXISTS (
        SELECT 1 FROM retailer_applications a
        WHERE a.id = g.application_id AND a.status IN ('pending', 'docs_requested'))
    LIMIT 100`);

  let workspaces = 0;
  for (const row of stale.rows as Array<{ id: string; account_id: string | null; store_id: string | null }>) {
    await db.transaction(async (tx) => {
      if (row.store_id) {
        await tx.execute(sql`DELETE FROM product_chat_sessions WHERE store_id = ${row.store_id}`);
        await tx.execute(sql`DELETE FROM bulk_mockup_jobs WHERE store_id = ${row.store_id}`);
        await tx.execute(sql`DELETE FROM ai_catalog_submissions WHERE store_id = ${row.store_id}`);
        await tx.execute(sql`DELETE FROM inventory_adjustments WHERE variant_id IN (SELECT id FROM variants WHERE store_id = ${row.store_id})`);
        await tx.execute(sql`DELETE FROM variants WHERE store_id = ${row.store_id}`);
        await tx.execute(sql`DELETE FROM variant_groups WHERE store_id = ${row.store_id}`);
        await tx.execute(sql`DELETE FROM product_listings WHERE store_id = ${row.store_id}`);
      }
      await tx.execute(sql`DELETE FROM guest_quota_counters WHERE scope = ${`g:${row.id}`}`);
      await tx.execute(sql`DELETE FROM guest_sessions WHERE id = ${row.id}`);
      if (row.account_id) await tx.execute(sql`DELETE FROM retailer_accounts WHERE id = ${row.account_id}`);
      if (row.store_id) await tx.execute(sql`DELETE FROM retailer_stores WHERE id = ${row.store_id}`);
    });
    workspaces += 1;
  }

  await db.execute(sql`DELETE FROM guest_quota_counters WHERE day < (now() - interval '7 days')::date AND day > '1970-01-01'`);
  return { workspaces };
}
