-- 0141 (Phase 10): TDS under section 194-O and the netted retailer statement. Additive only: the running
-- image inserts neither TDS column (both default to 0), so every CHECK below still holds for its rows.
CREATE TABLE "tds_rates" (
	"id" text PRIMARY KEY NOT NULL,
	"rate_bp" integer NOT NULL,
	"no_pan_rate_bp" integer NOT NULL,
	"threshold_paise" bigint NOT NULL,
	"base" text NOT NULL,
	"effective_from" timestamp with time zone NOT NULL,
	"created_by_admin_id" text,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tds_rates_rate_range" CHECK ("rate_bp" BETWEEN 0 AND 10000 AND "no_pan_rate_bp" BETWEEN 0 AND 10000),
	CONSTRAINT "tds_rates_threshold_non_negative" CHECK ("threshold_paise" >= 0),
	CONSTRAINT "tds_rates_base" CHECK ("base" IN ('taxable', 'gross'))
);
--> statement-breakpoint
ALTER TABLE "tds_rates" ADD CONSTRAINT "tds_rates_created_by_admin_id_admin_accounts_id_fk" FOREIGN KEY ("created_by_admin_id") REFERENCES "public"."admin_accounts"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "tds_rates_effective_from_uniq" ON "tds_rates" USING btree ("effective_from");
--> statement-breakpoint
ALTER TABLE "payout_orders" ADD COLUMN "tds_paise" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "payout_orders" ADD COLUMN "tds_rate_bp_snap" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "payout_orders" ADD COLUMN "tds_base_snap" text;
--> statement-breakpoint
ALTER TABLE "payout_orders" ADD COLUMN "tds_base_paise" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "payout_orders" ADD CONSTRAINT "payout_orders_tds_snapshot" CHECK ("tds_paise" = 0 OR ("tds_rate_bp_snap" > 0 AND "tds_base_snap" IN ('taxable', 'gross')));
--> statement-breakpoint
ALTER TABLE "payouts" ADD COLUMN "tds_paise" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "payout_orders" DROP CONSTRAINT "payout_orders_v2_net_guard";
--> statement-breakpoint
ALTER TABLE "payout_orders" ADD CONSTRAINT "payout_orders_v2_net_guard" CHECK ("payout_orders"."calc_version" < 2
	OR "payout_orders"."net_paise" =
	   "payout_orders"."gross_paise" - "payout_orders"."fees_withheld_paise" - "payout_orders"."returned_items_paise" + "payout_orders"."reimbursement_paise"
	   - "payout_orders"."store_cash_held_paise" - "payout_orders"."commission_paise" - "payout_orders"."commission_tax_paise" - "payout_orders"."tcs_paise"
	   - "payout_orders"."tds_paise" - "payout_orders"."refunds_paise");
--> statement-breakpoint
ALTER TABLE "payouts" DROP CONSTRAINT "payouts_v2_net_components_guard";
--> statement-breakpoint
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_v2_net_components_guard" CHECK ("payouts"."calc_version" < 2
	OR (
	  "payouts"."net_paise" >= 0
	  AND "payouts"."carried_forward_paise" >= 0
	  AND ("payouts"."net_paise" = 0 OR "payouts"."carried_forward_paise" = 0)
	  AND "payouts"."net_paise" - "payouts"."carried_forward_paise" =
	      "payouts"."gross_paise" - "payouts"."fees_withheld_paise" - "payouts"."returned_items_paise" + "payouts"."discount_reimbursement_paise"
	      - "payouts"."store_cash_held_paise" - "payouts"."commission_paise" - "payouts"."commission_tax_paise" - "payouts"."tcs_paise" - "payouts"."tds_paise"
	      - "payouts"."refunds_held_paise" - "payouts"."dispute_hold_paise" + "payouts"."adjustments_paise"
	      + "payouts"."dispute_liabilities_paise" - "payouts"."recoveries_paise" - "payouts"."carried_in_paise"
	));
--> statement-breakpoint
ALTER TABLE "billing_statements" ADD COLUMN "statement" jsonb;
--> statement-breakpoint
ALTER TABLE "billing_statements" ADD COLUMN "closing_paise" bigint;
--> statement-breakpoint
ALTER TABLE "billing_statements" ADD COLUMN "pdf_key" text;
