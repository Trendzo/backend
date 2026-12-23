-- Commission invoices are per payout (one per store per cycle), issued by ClosetX when the payout completes.
-- The invoice's source is now one of order / POS sale / payout. The per-order commission job is retired.
ALTER TABLE "invoices" ADD COLUMN "payout_id" text;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_payout_id_payouts_id_fk" FOREIGN KEY ("payout_id") REFERENCES "public"."payouts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" DROP CONSTRAINT "invoices_source_guard";--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_source_guard" CHECK (num_nonnulls("invoices"."order_id", "invoices"."pos_sale_id", "invoices"."payout_id") = 1);--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_commission_per_payout_uniq" ON "invoices" USING btree ("payout_id") WHERE "invoices"."kind" = 'commission_invoice' AND "invoices"."payout_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "invoices_payout_idx" ON "invoices" USING btree ("payout_id");--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD COLUMN "order_id" text;--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "invoice_lines_order_idx" ON "invoice_lines" USING btree ("order_id");--> statement-breakpoint
DELETE FROM "money_jobs" WHERE "kind" = 'order.commission_invoice' AND "status" IN ('pending', 'running');
