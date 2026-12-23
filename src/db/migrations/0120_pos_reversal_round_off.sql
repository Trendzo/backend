-- A counter sale is paid rounded to the rupee, so what a return gives back is a share of that rounded figure, and its
-- credit note carries the difference as a round-off line (as the invoice already does).
ALTER TABLE "credit_notes" ADD COLUMN "round_off_reversed_paise" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_notes" DROP CONSTRAINT "credit_notes_money_guard";--> statement-breakpoint
ALTER TABLE "credit_notes" ADD CONSTRAINT "credit_notes_money_guard" CHECK ("credit_notes"."calc_version" < 2 OR (
        "credit_notes"."tax_reversed_paise" = "credit_notes"."cgst_reversed_paise" + "credit_notes"."sgst_reversed_paise" + "credit_notes"."igst_reversed_paise"
        AND "credit_notes"."grand_total_reversed_paise" = "credit_notes"."subtotal_reversed_paise" + "credit_notes"."tax_reversed_paise" + "credit_notes"."round_off_reversed_paise"
      ));--> statement-breakpoint
-- Sales rung before this refunded the line's net (taxable + tax); that stays what a return of them gives back.
ALTER TABLE "pos_sale_items" ADD COLUMN "line_payable_paise" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE "pos_sale_items" SET "line_payable_paise" = "net_line_paise";
