-- POS sale write path: a till's idempotency key is its own, a customer is one row per phone, a B2B buyer has an address,
-- a counter sale has one invoice, and a tender row can only be a real amount of a real kind.

-- Empty strings were stored as values (and counted as a GSTIN, making a walk-in a B2B buyer): they mean "not given".
UPDATE "pos_sales" SET "customer_name_snap" = NULLIF(btrim("customer_name_snap"), ''),
  "customer_phone_snap" = NULLIF(btrim("customer_phone_snap"), ''),
  "customer_gstin_snap" = NULLIF(btrim("customer_gstin_snap"), '')
 WHERE "customer_name_snap" IS NOT NULL OR "customer_phone_snap" IS NOT NULL OR "customer_gstin_snap" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_customers" ADD COLUMN "address" text;--> statement-breakpoint
UPDATE "pos_customers" SET "name" = NULLIF(btrim("name"), ''), "gstin" = NULLIF(btrim("gstin"), ''),
  "phone" = NULLIF(btrim("phone"), '');--> statement-breakpoint
-- Phones to one canonical form (+91 and ten digits for a number typed the Indian way), then one row per phone.
UPDATE "pos_customers" SET "phone" = CASE
    WHEN regexp_replace("phone", '\D', '', 'g') ~ '^[6-9][0-9]{9}$' THEN '+91' || regexp_replace("phone", '\D', '', 'g')
    WHEN regexp_replace("phone", '\D', '', 'g') ~ '^91[6-9][0-9]{9}$' THEN '+' || regexp_replace("phone", '\D', '', 'g')
    WHEN regexp_replace("phone", '\D', '', 'g') ~ '^0[6-9][0-9]{9}$' THEN '+91' || substr(regexp_replace("phone", '\D', '', 'g'), 2)
    ELSE "phone" END
 WHERE "phone" IS NOT NULL;--> statement-breakpoint
UPDATE "pos_sales" s SET "customer_id" = k."keep_id"
  FROM (SELECT "id", first_value("id") OVER (PARTITION BY "store_id", "phone" ORDER BY "created_at", "id") AS "keep_id"
          FROM "pos_customers" WHERE "phone" IS NOT NULL) k
 WHERE s."customer_id" = k."id" AND k."id" <> k."keep_id";--> statement-breakpoint
DELETE FROM "pos_customers" c USING (SELECT "id", first_value("id") OVER (PARTITION BY "store_id", "phone" ORDER BY "created_at", "id") AS "keep_id"
          FROM "pos_customers" WHERE "phone" IS NOT NULL) k
 WHERE c."id" = k."id" AND k."id" <> k."keep_id";--> statement-breakpoint
DROP INDEX "pos_customers_store_phone_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "pos_customers_store_phone_uniq" ON "pos_customers" USING btree ("store_id","phone") WHERE "pos_customers"."phone" IS NOT NULL;--> statement-breakpoint

ALTER TABLE "pos_sales" ADD COLUMN "customer_address_snap" text;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD COLUMN "request_hash" text;--> statement-breakpoint
DROP INDEX "pos_sales_idempotency_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "pos_sales_store_idempotency_idx" ON "pos_sales" USING btree ("store_id","idempotency_key");--> statement-breakpoint
ALTER TABLE "pos_sales" ADD CONSTRAINT "pos_sales_original_sale_id_pos_sales_id_fk" FOREIGN KEY ("original_sale_id") REFERENCES "public"."pos_sales"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint

-- A tender row of nothing carries no money (the sale row still holds the totals), and a phantom over-tender on a
-- card or UPI leg is a typo of the amount.
DELETE FROM "pos_payments" WHERE "amount_paise" <= 0;--> statement-breakpoint
UPDATE "pos_payments" SET "tendered_paise" = "amount_paise" WHERE "tendered_paise" IS NOT NULL AND "tendered_paise" < "amount_paise";--> statement-breakpoint
UPDATE "pos_payments" SET "tendered_paise" = "amount_paise", "change_paise" = 0
 WHERE "method" <> 'cash' AND ("change_paise" <> 0 OR ("tendered_paise" IS NOT NULL AND "tendered_paise" <> "amount_paise"));--> statement-breakpoint
ALTER TABLE "pos_payments" ADD CONSTRAINT "pos_payments_direction_guard" CHECK ("pos_payments"."direction" in ('collect', 'refund'));--> statement-breakpoint
ALTER TABLE "pos_payments" ADD CONSTRAINT "pos_payments_amount_guard" CHECK ("pos_payments"."amount_paise" > 0);--> statement-breakpoint
ALTER TABLE "pos_payments" ADD CONSTRAINT "pos_payments_tendered_guard" CHECK ("pos_payments"."tendered_paise" IS NULL OR "pos_payments"."tendered_paise" >= "pos_payments"."amount_paise");--> statement-breakpoint
ALTER TABLE "pos_payments" ADD CONSTRAINT "pos_payments_non_cash_exact_guard" CHECK ("pos_payments"."method" = 'cash' OR ("pos_payments"."change_paise" = 0 AND ("pos_payments"."tendered_paise" IS NULL OR "pos_payments"."tendered_paise" = "pos_payments"."amount_paise")));--> statement-breakpoint

DROP INDEX "invoices_pos_sale_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_pos_sale_uniq" ON "invoices" USING btree ("pos_sale_id") WHERE "invoices"."pos_sale_id" IS NOT NULL;
