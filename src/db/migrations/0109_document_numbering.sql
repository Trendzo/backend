-- Document numbering becomes one fixed format: {SERIES}/{FY4}/{SEQ6} (15 characters, under the GST
-- limit of 16), one series per document kind per seller per Indian financial year. The editable
-- pattern/prefix/reset-cycle rules are gone: every one of those knobs could produce a number the GST
-- rules reject. Documents already issued keep their numbers (calc_version = 1); new ones are checked.
DROP TABLE "invoice_numbering_rules";--> statement-breakpoint
DROP TYPE "public"."invoice_reset_cycle";--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "calc_version" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "held_item_id" text;--> statement-breakpoint
ALTER TABLE "credit_notes" ADD COLUMN "calc_version" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_entity_number_uniq" ON "invoices" USING btree ("legal_entity_id","invoice_number");--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_tax_per_order_uniq" ON "invoices" USING btree ("order_id") WHERE "invoices"."kind" = 'tax_invoice';--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_commission_per_order_uniq" ON "invoices" USING btree ("order_id") WHERE "invoices"."kind" = 'commission_invoice';--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_held_item_uniq" ON "invoices" USING btree ("held_item_id") WHERE "invoices"."held_item_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "credit_notes_entity_number_uniq" ON "credit_notes" USING btree ("legal_entity_id","credit_note_number");--> statement-breakpoint
CREATE UNIQUE INDEX "credit_notes_refund_uniq" ON "credit_notes" USING btree ("refund_id") WHERE "credit_notes"."refund_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_number_format_guard" CHECK ("invoices"."calc_version" < 2 OR "invoices"."invoice_number" ~ '^[A-Z]{3}/[0-9]{4}/[0-9]{6}$');--> statement-breakpoint
ALTER TABLE "credit_notes" ADD CONSTRAINT "credit_notes_number_format_guard" CHECK ("credit_notes"."calc_version" < 2 OR "credit_notes"."credit_note_number" ~ '^[A-Z]{3}/[0-9]{4}/[0-9]{6}$');
