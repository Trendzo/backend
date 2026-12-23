-- 0124 (Phase 7): an order cancelled before delivery gives back the coupon (and single-use voucher) it used.
-- `restored_at` marks the redemption row as given back, so the restore runs once and the history stays.
ALTER TABLE "promotion_redemptions" ADD COLUMN "restored_at" timestamp with time zone;
