-- Weighted-average cost per variant. A table of its own, not a column: variant rows are returned whole
-- by many endpoints (some public), and wholesale cost must never travel with them.
CREATE TABLE "variant_costs" (
  "variant_id" text PRIMARY KEY REFERENCES "variants"("id") ON DELETE CASCADE,
  "cost_paise" bigint NOT NULL,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "variant_costs_amount_guard" CHECK ("cost_paise" >= 0)
);
--> statement-breakpoint

-- Private files of a store's own books (supplier bills, expense receipts). Documents refer to them by id,
-- never by storage key, so a key from a client can never be signed.
CREATE TABLE "finance_attachments" (
  "id" text PRIMARY KEY,
  "store_id" text NOT NULL REFERENCES "retailer_stores"("id"),
  "key" text NOT NULL,
  "content_type" text NOT NULL,
  "bytes" integer NOT NULL,
  "uploaded_by" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "finance_attachments_store_id_uq" UNIQUE ("store_id", "id")
);
