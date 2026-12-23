/**
 * Move a guest workspace into an EXISTING store: a guest who logs in to an account they
 * already had. (Signing up needs no move: the guest account itself becomes the real one,
 * see upgrade.ts.) Rows keep their ids so an open wizard or chat survives the move.
 */
import { sql } from 'drizzle-orm';
import type { db } from '@/db/client.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { revokeAccountSessions } from '@/shared/sessions/device-session.js';
import { findGuestAccount } from './upgrade.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type ClaimResult = { status: 'claimed'; moved: number } | { status: 'missing'; moved: 0 };

export async function claimGuestWorkspace(
  tx: Tx,
  input: {
    guest: { sessionId: string; secret: string };
    target: { accountId: string; storeId: string };
  },
): Promise<ClaimResult> {
  const { target } = input;
  const guest = await findGuestAccount(tx, input.guest);
  if (!guest) return { status: 'missing', moved: 0 };
  // Serialise with a concurrent claim of the same workspace.
  await tx.execute(sql`SELECT id FROM retailer_accounts WHERE id = ${guest.accountId} FOR UPDATE`);
  const guestStore = guest.storeId;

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

  // The credential must be revoked BEFORE the account row goes (the FK nulls account_id on delete).
  await revokeAccountSessions(tx, guest.accountId, 'claimed');
  await tx.execute(sql`DELETE FROM allowance_counters WHERE scope = ${`store:${guestStore}`}`);
  await tx.execute(sql`DELETE FROM retailer_accounts WHERE id = ${guest.accountId}`);
  await tx.execute(sql`DELETE FROM retailer_stores WHERE id = ${guestStore}`);

  return { status: 'claimed', moved: moved.rows.length };
}
