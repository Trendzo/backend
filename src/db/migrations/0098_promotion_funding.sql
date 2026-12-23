-- 0098: who funds a promotion (Phase 2.4k).
--
-- Settlement reimburses the retailer only for discounts it did not fund. Until now every
-- discount was treated as platform-funded. A retailer-issued promotion is always retailer-funded;
-- admin/system promotions default to platform-funded and may be marked retailer-funded.
CREATE TYPE "public"."promotion_funded_by" AS ENUM('retailer', 'platform');
--> statement-breakpoint
ALTER TABLE "promotions" ADD COLUMN "funded_by" "promotion_funded_by" DEFAULT 'platform' NOT NULL;
--> statement-breakpoint
UPDATE "promotions" SET "funded_by" = 'retailer' WHERE "issuer_type" = 'retailer';
--> statement-breakpoint
ALTER TABLE "promotions" ADD CONSTRAINT "promotions_retailer_funding_guard" CHECK ("issuer_type" <> 'retailer' OR "funded_by" = 'retailer');
