/**
 * Delete abandoned GUEST workspaces: guest accounts whose device sessions have all been idle
 * past `guest_retention_days`. Signed-up accounts are never swept (their drafts are real
 * work). Also prunes old per-day counters (lifetime counters go with their store).
 */
import { sql } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { SIGNUP_SETTINGS } from '@/shared/settings/definitions.js';
import { readSetting } from '@/shared/settings/registry.js';

export async function sweepGuestWorkspaces(db: typeof Db): Promise<{ workspaces: number }> {
  const retentionDays = await readSetting(SIGNUP_SETTINGS.guestRetentionDays);
  const cutoff = new Date(Date.now() - retentionDays * 86_400_000);

  const stale = await db.execute(sql`
    SELECT a.id AS account_id, a.store_id
      FROM retailer_accounts a
     WHERE a.status = 'guest'
       AND NOT EXISTS (SELECT 1 FROM retailer_device_sessions s WHERE s.account_id = a.id AND s.last_seen_at >= ${cutoff})
     LIMIT 100`);

  let workspaces = 0;
  for (const row of stale.rows as Array<{ account_id: string; store_id: string | null }>) {
    await db.transaction(async (tx) => {
      if (row.store_id) {
        await tx.execute(sql`DELETE FROM product_chat_sessions WHERE store_id = ${row.store_id}`);
        await tx.execute(sql`DELETE FROM bulk_mockup_jobs WHERE store_id = ${row.store_id}`);
        await tx.execute(sql`DELETE FROM ai_catalog_submissions WHERE store_id = ${row.store_id}`);
        await tx.execute(sql`DELETE FROM inventory_adjustments WHERE variant_id IN (SELECT id FROM variants WHERE store_id = ${row.store_id})`);
        await tx.execute(sql`DELETE FROM variants WHERE store_id = ${row.store_id}`);
        await tx.execute(sql`DELETE FROM variant_groups WHERE store_id = ${row.store_id}`);
        await tx.execute(sql`DELETE FROM product_listings WHERE store_id = ${row.store_id}`);
        await tx.execute(sql`DELETE FROM allowance_counters WHERE scope = ${`store:${row.store_id}`}`);
      }
      await tx.execute(sql`DELETE FROM retailer_device_sessions WHERE account_id = ${row.account_id}`);
      await tx.execute(sql`DELETE FROM retailer_accounts WHERE id = ${row.account_id}`);
      if (row.store_id) await tx.execute(sql`DELETE FROM retailer_stores WHERE id = ${row.store_id}`);
    });
    workspaces += 1;
  }

  await db.execute(sql`DELETE FROM allowance_counters WHERE day < (now() - interval '7 days')::date AND day > '1970-01-01'`);
  return { workspaces };
}
