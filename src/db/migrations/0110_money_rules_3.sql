-- Money rules 3: GST is computed per line, and the GST invoice is written on the value of supply.
--
-- A discount the RETAILER funds lowers the price she sold at. A discount ClosetX funds (a ClosetX coupon,
-- loyalty points) is ClosetX paying her, so it does not lower the taxable value. Who bears the GST on that
-- ClosetX-funded part is one global switch, snapshotted on each order:
--   customer : the discount is a payment against the tax-inclusive total (customer pays tax on the full value)
--   platform : the customer's price is unchanged; ClosetX pays the GST on its own discount as a top-up
-- Orders placed before this keep money_rules_version 1/2 and their stored tax figures.
CREATE TYPE "public"."coupon_gst_mode" AS ENUM('customer', 'platform');--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "money_rules_version" SET DEFAULT 3;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "coupon_gst_mode" "coupon_gst_mode" DEFAULT 'platform' NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "gst_topup_paise" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "retailer_funded_alloc_paise" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "gst_topup_alloc_paise" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
INSERT INTO "platform_config" ("key", "value", "description")
VALUES ('coupon_gst_mode', '"platform"'::jsonb, 'Who bears the GST on a platform-funded discount: "customer" (a payment against the tax-inclusive total) or "platform" (ClosetX pays the GST on it).')
ON CONFLICT ("key") DO NOTHING;--> statement-breakpoint
-- Invoices: ClosetX-paid share, round-off, and the rules-2 money identity (TCS is a memo, not part of the total).
ALTER TABLE "invoices" ADD COLUMN "platform_funded_paise" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "round_off_paise" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" DROP CONSTRAINT "invoices_gst_split_guard";--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_gst_split_guard" CHECK ("invoices"."calc_version" < 2 AND (
          ("invoices"."tax_split_kind" = 'intra_state'
            AND "invoices"."igst_paise" = 0
            AND "invoices"."cgst_paise" + "invoices"."sgst_paise" + "invoices"."taxable_value_paise" >= 0
            AND "invoices"."cgst_paise" + "invoices"."sgst_paise" = "invoices"."grand_total_paise" - "invoices"."subtotal_paise" + "invoices"."discount_paise" - "invoices"."tcs_paise")
          OR ("invoices"."tax_split_kind" = 'inter_state'
            AND "invoices"."cgst_paise" = 0
            AND "invoices"."sgst_paise" = 0
            AND "invoices"."igst_paise" = "invoices"."grand_total_paise" - "invoices"."subtotal_paise" + "invoices"."discount_paise" - "invoices"."tcs_paise")
        ) OR "invoices"."calc_version" >= 2 AND (
          "invoices"."taxable_value_paise" = "invoices"."subtotal_paise" - "invoices"."discount_paise"
          AND "invoices"."grand_total_paise" = "invoices"."taxable_value_paise" + "invoices"."cgst_paise" + "invoices"."sgst_paise" + "invoices"."igst_paise" + "invoices"."round_off_paise"
          AND (("invoices"."tax_split_kind" = 'intra_state' AND "invoices"."igst_paise" = 0)
            OR ("invoices"."tax_split_kind" = 'inter_state' AND "invoices"."cgst_paise" = 0 AND "invoices"."sgst_paise" = 0))
        ));--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_platform_funded_guard" CHECK ("invoices"."platform_funded_paise" >= 0 AND "invoices"."platform_funded_paise" <= "invoices"."grand_total_paise");--> statement-breakpoint
CREATE TABLE "invoice_lines" (
	"id" text PRIMARY KEY NOT NULL,
	"invoice_id" text NOT NULL,
	"line_no" smallint NOT NULL,
	"order_item_id" text,
	"pos_sale_item_id" text,
	"description" text NOT NULL,
	"hsn" text,
	"qty" integer NOT NULL,
	"unit_price_paise" integer NOT NULL,
	"gross_paise" integer NOT NULL,
	"discount_paise" integer DEFAULT 0 NOT NULL,
	"taxable_value_paise" integer NOT NULL,
	"gst_rate_bp" integer NOT NULL,
	"cgst_paise" integer DEFAULT 0 NOT NULL,
	"sgst_paise" integer DEFAULT 0 NOT NULL,
	"igst_paise" integer DEFAULT 0 NOT NULL,
	"line_total_paise" integer NOT NULL,
	CONSTRAINT "invoice_lines_math_guard" CHECK ("invoice_lines"."qty" > 0
        AND "invoice_lines"."taxable_value_paise" = "invoice_lines"."gross_paise" - "invoice_lines"."discount_paise"
        AND "invoice_lines"."line_total_paise" = "invoice_lines"."taxable_value_paise" + "invoice_lines"."cgst_paise" + "invoice_lines"."sgst_paise" + "invoice_lines"."igst_paise")
);--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_lines_invoice_line_uniq" ON "invoice_lines" USING btree ("invoice_id","line_no");--> statement-breakpoint
CREATE INDEX "invoice_lines_order_item_idx" ON "invoice_lines" USING btree ("order_item_id");--> statement-breakpoint
CREATE INDEX "invoice_lines_pos_sale_item_idx" ON "invoice_lines" USING btree ("pos_sale_item_id");
