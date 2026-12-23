-- Baseline-gap migration. These objects exist in every environment that was built or
-- patched with `drizzle-kit push` (production, staging) but were never captured in a
-- migration (see the note in 0033), so an empty database built from the migrations alone
-- was missing them: community posts, moodboards, loyalty (consumer_loyalty, loyalty_transactions.balance_version_after) + referrals, consumers.referral_code,
-- payouts.discount_reimbursement_paise and three moderation_target_type labels.
-- Every statement is idempotent: a no-op where the object already exists, a CREATE on a
-- fresh database. After this migration `migrate` from empty == the Drizzle schema
-- (enforced by test/schema-parity.test.ts).
DO $$ BEGIN
  CREATE TYPE "public"."moodboard_status" AS ENUM('active', 'taken_down');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "public"."post_comment_status" AS ENUM('active', 'taken_down', 'hidden_pending_review');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
ALTER TYPE "public"."moderation_target_type" ADD VALUE IF NOT EXISTS 'reel';
--> statement-breakpoint
ALTER TYPE "public"."moderation_target_type" ADD VALUE IF NOT EXISTS 'reel_comment';
--> statement-breakpoint
ALTER TYPE "public"."moderation_target_type" ADD VALUE IF NOT EXISTS 'post_comment';
--> statement-breakpoint
ALTER TABLE "consumers" ADD COLUMN IF NOT EXISTS "referral_code" text;
--> statement-breakpoint
ALTER TABLE "payouts" ADD COLUMN IF NOT EXISTS "discount_reimbursement_paise" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "consumer_loyalty" (
	"id" text PRIMARY KEY NOT NULL,
	"consumer_id" text NOT NULL,
	"balance_points" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "consumer_loyalty_balance_non_negative" CHECK ("consumer_loyalty"."balance_points" >= 0)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "community_posts" (
	"id" text PRIMARY KEY NOT NULL,
	"consumer_id" text NOT NULL,
	"body" text NOT NULL,
	"media" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" "community_post_status" DEFAULT 'active' NOT NULL,
	"like_count" integer DEFAULT 0 NOT NULL,
	"comment_count" integer DEFAULT 0 NOT NULL,
	"save_count" integer DEFAULT 0 NOT NULL,
	"takedown_reason" text,
	"takedown_by_admin_id" text,
	"takedown_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "community_posts_counters_guard" CHECK ("community_posts"."like_count" >= 0 AND "community_posts"."comment_count" >= 0 AND "community_posts"."save_count" >= 0),
	CONSTRAINT "community_posts_takedown_guard" CHECK (("community_posts"."status" <> 'taken_down'
            AND "community_posts"."takedown_reason" IS NULL
            AND "community_posts"."takedown_by_admin_id" IS NULL
            AND "community_posts"."takedown_at" IS NULL)
        OR ("community_posts"."status" = 'taken_down'
            AND "community_posts"."takedown_reason" IS NOT NULL
            AND "community_posts"."takedown_by_admin_id" IS NOT NULL
            AND "community_posts"."takedown_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "community_posts" ADD COLUMN IF NOT EXISTS "like_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "community_posts" ADD COLUMN IF NOT EXISTS "comment_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "community_posts" ADD COLUMN IF NOT EXISTS "save_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "community_posts" ADD CONSTRAINT "community_posts_counters_guard" CHECK ("like_count" >= 0 AND "comment_count" >= 0 AND "save_count" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "post_comments" (
	"id" text PRIMARY KEY NOT NULL,
	"post_id" text NOT NULL,
	"consumer_id" text NOT NULL,
	"body" text NOT NULL,
	"status" "post_comment_status" DEFAULT 'active' NOT NULL,
	"takedown_reason" text,
	"takedown_by_admin_id" text,
	"takedown_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_comments_takedown_guard" CHECK (("post_comments"."status" <> 'taken_down'
            AND "post_comments"."takedown_reason" IS NULL
            AND "post_comments"."takedown_by_admin_id" IS NULL
            AND "post_comments"."takedown_at" IS NULL)
        OR ("post_comments"."status" = 'taken_down'
            AND "post_comments"."takedown_reason" IS NOT NULL
            AND "post_comments"."takedown_by_admin_id" IS NOT NULL
            AND "post_comments"."takedown_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "post_likes" (
	"id" text PRIMARY KEY NOT NULL,
	"post_id" text NOT NULL,
	"consumer_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "post_saves" (
	"id" text PRIMARY KEY NOT NULL,
	"post_id" text NOT NULL,
	"consumer_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "moodboards" (
	"id" text PRIMARY KEY NOT NULL,
	"consumer_id" text NOT NULL,
	"name" text NOT NULL,
	"note" text,
	"is_public" boolean DEFAULT false NOT NULL,
	"status" "moodboard_status" DEFAULT 'active' NOT NULL,
	"takedown_reason" text,
	"takedown_by_admin_id" text,
	"takedown_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "moodboards_takedown_guard" CHECK (("moodboards"."status" <> 'taken_down'
            AND "moodboards"."takedown_reason" IS NULL
            AND "moodboards"."takedown_by_admin_id" IS NULL
            AND "moodboards"."takedown_at" IS NULL)
        OR ("moodboards"."status" = 'taken_down'
            AND "moodboards"."takedown_reason" IS NOT NULL
            AND "moodboards"."takedown_by_admin_id" IS NOT NULL
            AND "moodboards"."takedown_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "moodboard_items" (
	"id" text PRIMARY KEY NOT NULL,
	"moodboard_id" text NOT NULL,
	"listing_id" text NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "referrals" (
	"id" text PRIMARY KEY NOT NULL,
	"referrer_consumer_id" text NOT NULL,
	"referee_consumer_id" text NOT NULL,
	"referrer_points" integer NOT NULL,
	"referee_points" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "consumer_loyalty" ADD CONSTRAINT "consumer_loyalty_consumer_id_consumers_id_fk" FOREIGN KEY ("consumer_id") REFERENCES "public"."consumers"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "community_posts" ADD CONSTRAINT "community_posts_consumer_id_consumers_id_fk" FOREIGN KEY ("consumer_id") REFERENCES "public"."consumers"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "community_posts" ADD CONSTRAINT "community_posts_takedown_by_admin_id_admin_accounts_id_fk" FOREIGN KEY ("takedown_by_admin_id") REFERENCES "public"."admin_accounts"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "post_comments" ADD CONSTRAINT "post_comments_post_id_community_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."community_posts"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "post_comments" ADD CONSTRAINT "post_comments_consumer_id_consumers_id_fk" FOREIGN KEY ("consumer_id") REFERENCES "public"."consumers"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "post_comments" ADD CONSTRAINT "post_comments_takedown_by_admin_id_admin_accounts_id_fk" FOREIGN KEY ("takedown_by_admin_id") REFERENCES "public"."admin_accounts"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "post_likes" ADD CONSTRAINT "post_likes_post_id_community_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."community_posts"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "post_likes" ADD CONSTRAINT "post_likes_consumer_id_consumers_id_fk" FOREIGN KEY ("consumer_id") REFERENCES "public"."consumers"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "post_saves" ADD CONSTRAINT "post_saves_post_id_community_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."community_posts"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "post_saves" ADD CONSTRAINT "post_saves_consumer_id_consumers_id_fk" FOREIGN KEY ("consumer_id") REFERENCES "public"."consumers"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "moodboard_items" ADD CONSTRAINT "moodboard_items_moodboard_id_moodboards_id_fk" FOREIGN KEY ("moodboard_id") REFERENCES "public"."moodboards"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "moodboard_items" ADD CONSTRAINT "moodboard_items_listing_id_product_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."product_listings"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "moodboards" ADD CONSTRAINT "moodboards_consumer_id_consumers_id_fk" FOREIGN KEY ("consumer_id") REFERENCES "public"."consumers"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "moodboards" ADD CONSTRAINT "moodboards_takedown_by_admin_id_admin_accounts_id_fk" FOREIGN KEY ("takedown_by_admin_id") REFERENCES "public"."admin_accounts"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "referrals" ADD CONSTRAINT "referrals_referrer_consumer_id_consumers_id_fk" FOREIGN KEY ("referrer_consumer_id") REFERENCES "public"."consumers"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "referrals" ADD CONSTRAINT "referrals_referee_consumer_id_consumers_id_fk" FOREIGN KEY ("referee_consumer_id") REFERENCES "public"."consumers"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "consumers_referral_code_idx" ON "consumers" USING btree ("referral_code");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "consumer_loyalty_consumer_idx" ON "consumer_loyalty" USING btree ("consumer_id");
--> statement-breakpoint
ALTER TABLE "loyalty_transactions" ADD COLUMN IF NOT EXISTS "balance_version_after" integer;
--> statement-breakpoint
UPDATE "loyalty_transactions" t SET "balance_version_after" = r.rn
  FROM (SELECT id, row_number() OVER (PARTITION BY consumer_id ORDER BY at, id) AS rn
          FROM "loyalty_transactions" WHERE "balance_version_after" IS NULL) r
 WHERE t.id = r.id AND t."balance_version_after" IS NULL;
--> statement-breakpoint
ALTER TABLE "loyalty_transactions" ALTER COLUMN "balance_version_after" SET NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_transactions_consumer_version_idx" ON "loyalty_transactions" USING btree ("consumer_id","balance_version_after");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "community_posts_consumer_created_idx" ON "community_posts" USING btree ("consumer_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "community_posts_status_idx" ON "community_posts" USING btree ("status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "post_comments_post_created_idx" ON "post_comments" USING btree ("post_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "post_comments_consumer_created_idx" ON "post_comments" USING btree ("consumer_id","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "post_likes_post_consumer_uniq" ON "post_likes" USING btree ("post_id","consumer_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "post_likes_consumer_created_idx" ON "post_likes" USING btree ("consumer_id","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "post_saves_post_consumer_uniq" ON "post_saves" USING btree ("post_id","consumer_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "post_saves_consumer_created_idx" ON "post_saves" USING btree ("consumer_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "moodboard_items_moodboard_idx" ON "moodboard_items" USING btree ("moodboard_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "moodboard_items_board_listing_idx" ON "moodboard_items" USING btree ("moodboard_id","listing_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "moodboards_consumer_created_idx" ON "moodboards" USING btree ("consumer_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "moodboards_status_idx" ON "moodboards" USING btree ("status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "moodboards_public_idx" ON "moodboards" USING btree ("is_public");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "referrals_referee_idx" ON "referrals" USING btree ("referee_consumer_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "referrals_referrer_referee_idx" ON "referrals" USING btree ("referrer_consumer_id","referee_consumer_id");
