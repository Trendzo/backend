-- TCS rate becomes an effective-dated, append-only schedule (one source for the rate), and each payout
-- row records the rate its TCS was taken at.
CREATE TABLE "tcs_rates" (
	"id" text PRIMARY KEY NOT NULL,
	"rate_bp" integer NOT NULL,
	"effective_from" timestamp with time zone NOT NULL,
	"created_by_admin_id" text,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tcs_rates_rate_range" CHECK ("tcs_rates"."rate_bp" >= 0 AND "tcs_rates"."rate_bp" <= 10000)
);--> statement-breakpoint
ALTER TABLE "tcs_rates" ADD CONSTRAINT "tcs_rates_created_by_admin_id_admin_accounts_id_fk" FOREIGN KEY ("created_by_admin_id") REFERENCES "public"."admin_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tcs_rates_effective_from_uniq" ON "tcs_rates" USING btree ("effective_from");--> statement-breakpoint
INSERT INTO "tcs_rates" ("id", "rate_bp", "effective_from", "reason")
  VALUES ('tcsr_initial', COALESCE((SELECT ("value" #>> '{}')::int FROM "platform_config" WHERE "key" = 'tcs_rate_bp'), 100), '1970-01-01T00:00:00Z', 'Carried over from platform_config');--> statement-breakpoint
DELETE FROM "platform_config" WHERE "key" = 'tcs_rate_bp';--> statement-breakpoint
ALTER TABLE "payout_orders" ADD COLUMN "tcs_rate_bp_snap" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE "payout_orders" po SET "tcs_rate_bp_snap" = o."tcs_rate_bp_snap" FROM "orders" o WHERE o."id" = po."order_id";
