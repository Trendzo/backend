-- 0142 (Phase 11): the stock ledger. Additive. The new reasons are only used from 0143 on, because a new
-- enum value cannot be used in the transaction that adds it.
ALTER TYPE "public"."inventory_adjustment_reason" ADD VALUE IF NOT EXISTS 'opening_balance';
--> statement-breakpoint
ALTER TYPE "public"."inventory_adjustment_reason" ADD VALUE IF NOT EXISTS 'purchase_receipt';
--> statement-breakpoint
ALTER TYPE "public"."inventory_adjustment_reason" ADD VALUE IF NOT EXISTS 'purchase_return';
--> statement-breakpoint
ALTER TABLE "inventory_adjustments" ADD COLUMN "by_db" boolean DEFAULT false NOT NULL;
