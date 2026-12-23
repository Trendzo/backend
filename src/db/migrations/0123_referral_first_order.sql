-- 0123 (Phase 7): a referral is linked when the code is redeemed and paid when the referee's first order is closed.
-- Every referral that exists today was paid at redeem, so it is 'rewarded'; new rows start 'pending'.
ALTER TABLE "referrals" ADD COLUMN "status" text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
UPDATE "referrals" SET "status" = 'rewarded';--> statement-breakpoint
ALTER TABLE "referrals" ADD COLUMN "rewarded_at" timestamp with time zone;--> statement-breakpoint
UPDATE "referrals" SET "rewarded_at" = "created_at";--> statement-breakpoint
ALTER TABLE "referrals" ADD COLUMN "reward_order_id" text;--> statement-breakpoint
ALTER TABLE "referrals" ADD COLUMN "rejected_reason" text;--> statement-breakpoint
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_reward_order_id_orders_id_fk" FOREIGN KEY ("reward_order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_status" CHECK ("referrals"."status" IN ('pending','rewarded','rejected'));
