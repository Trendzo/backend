-- Place of supply is a fact of the invoice, not something a report guesses: the portal rejects a row that charges
-- CGST+SGST when the place of supply is another state, or IGST when it is the seller's own.
ALTER TABLE "invoices" ADD COLUMN "place_of_supply" text;--> statement-breakpoint
-- Issued invoices are immutable, so the one-off backfill steps aside from the guard, then puts it back.
ALTER TABLE "invoices" DISABLE TRIGGER "invoices_immutable_trg";--> statement-breakpoint
-- Within the state: the seller's own state.
UPDATE "invoices" SET "place_of_supply" = "store_state_code_snap" WHERE "tax_split_kind" = 'intra_state';--> statement-breakpoint
-- Across states: the delivery state of an online order, the buyer's GSTIN state at the counter, the retailer's state on
-- a commission invoice. Where none of these was recorded it stays empty and a return for that month asks for a repair.
UPDATE "invoices" i SET "place_of_supply" = o."address_state_code_snap"
  FROM "orders" o WHERE i."order_id" = o."id" AND i."tax_split_kind" = 'inter_state';--> statement-breakpoint
UPDATE "invoices" SET "place_of_supply" = left("consumer_gstin_snap", 2)
  WHERE "tax_split_kind" = 'inter_state' AND "pos_sale_id" IS NOT NULL AND "consumer_gstin_snap" IS NOT NULL;--> statement-breakpoint
UPDATE "invoices" i SET "place_of_supply" = s."state_code"
  FROM "retailer_stores" s WHERE i."store_id" = s."id" AND i."tax_split_kind" = 'inter_state' AND i."payout_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ENABLE TRIGGER "invoices_immutable_trg";--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_place_of_supply_split" CHECK (("invoices"."tax_split_kind" = 'intra_state' AND "invoices"."place_of_supply" = "invoices"."store_state_code_snap") OR "invoices"."tax_split_kind" = 'inter_state');
