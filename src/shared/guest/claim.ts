/**
 * Move a guest workspace into a real store. ONE function, two triggers: admin approval of a
 * linked application, and login to an existing account. Rows keep their ids so an open
 * wizard or chat survives the move.
 */
import { sql } from 'drizzle-orm';
import type { db } from '@/db/client.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type ClaimResult =
  | { status: 'claimed'; moved: number }
  | { status: 'already_claimed' | 'missing'; moved: 0 };

export async function claimGuestWorkspace(
  tx: Tx,
  input: {
    guestSessionId: string;
    target: { accountId: string; storeId: string };
    via: 'application' | 'login';
  },
): Promise<ClaimResult> {
  const { guestSessionId, target, via } = input;

  const found = await tx.execute(
    sql`SELECT id, account_id, store_id, claimed_at FROM guest_sessions WHERE id = ${guestSessionId} FOR UPDATE`,
  );
  const s = found.rows[0] as
    | { id: string; account_id: string | null; store_id: string | null; claimed_at: Date | null }
    | undefined;
  if (!s || !s.store_id) return { status: 'missing', moved: 0 };
  if (s.claimed_at) return { status: 'already_claimed', moved: 0 };
  const guestStore = s.store_id;
  const guestAccount = s.account_id;

  // A chat turn in flight would write to the draft it is building mid-move.
  const busy = await tx.execute(
    sql`SELECT 1 FROM product_chat_sessions
        WHERE store_id = ${guestStore} AND turn_locked_until IS NOT NULL AND turn_locked_until > now() LIMIT 1`,
  );
  if (busy.rows.length) {
    throw new AppError(409, ErrorCode.GuestBusy, 'Your AI chat is still working. Try again in a moment.');
  }

  // SKU / barcode are unique per store: re-key colliding guest variants before they move in.
  await tx.execute(sql`
    UPDATE variants v SET sku = v.sku || '-' || substr(v.id, length(v.id) - 5)
    WHERE v.store_id = ${guestStore} AND v.sku IS NOT NULL
      AND EXISTS (SELECT 1 FROM variants t WHERE t.store_id = ${target.storeId} AND t.sku = v.sku)`);
  await tx.execute(sql`
    UPDATE variants v SET barcode = NULL
    WHERE v.store_id = ${guestStore} AND v.barcode IS NOT NULL
      AND EXISTS (SELECT 1 FROM variants t WHERE t.store_id = ${target.storeId} AND t.barcode = v.barcode)`);

  const moved = await tx.execute(
    sql`UPDATE product_listings SET store_id = ${target.storeId} WHERE store_id = ${guestStore} RETURNING id`,
  );
  await tx.execute(sql`UPDATE variant_groups SET store_id = ${target.storeId} WHERE store_id = ${guestStore}`);
  await tx.execute(sql`UPDATE variants SET store_id = ${target.storeId} WHERE store_id = ${guestStore}`);
  await tx.execute(
    sql`UPDATE product_chat_sessions SET store_id = ${target.storeId}, retailer_id = ${target.accountId}
        WHERE store_id = ${guestStore}`,
  );
  await tx.execute(sql`UPDATE bulk_mockup_jobs SET store_id = ${target.storeId} WHERE store_id = ${guestStore}`);
  await tx.execute(sql`UPDATE ai_catalog_submissions SET store_id = ${target.storeId} WHERE store_id = ${guestStore}`);

  await tx.execute(sql`
    UPDATE guest_sessions
    SET claimed_at = now(), claimed_store_id = ${target.storeId}, claimed_via = ${via},
        account_id = NULL, store_id = NULL
    WHERE id = ${guestSessionId}`);
  if (guestAccount) await tx.execute(sql`DELETE FROM retailer_accounts WHERE id = ${guestAccount}`);
  await tx.execute(sql`DELETE FROM retailer_stores WHERE id = ${guestStore}`);

  return { status: 'claimed', moved: moved.rows.length };
}
