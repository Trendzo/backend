-- 0106: reconciliation v2 — a settlement can carry refunds and chargebacks as well as payments, records
-- the gateway's fee and tax, and says where it came from (an admin's upload, or the scheduled fetch
-- from the gateway's API). One API-sourced settlement per (gateway, window) keeps the scheduled job
-- idempotent however many times it runs.
CREATE TYPE "public"."payment_settlement_entry_kind" AS ENUM('payment', 'refund', 'chargeback');
ALTER TYPE "public"."payment_settlement_entry_match_status" ADD VALUE 'currency_mismatch';
ALTER TYPE "public"."payment_settlement_entry_match_status" ADD VALUE 'chargeback';

ALTER TABLE "payment_settlement_entries" ADD COLUMN "kind" "payment_settlement_entry_kind" DEFAULT 'payment' NOT NULL;
ALTER TABLE "payment_settlement_entries" ADD COLUMN "fee_paise" integer DEFAULT 0 NOT NULL;
ALTER TABLE "payment_settlement_entries" ADD COLUMN "tax_paise" integer DEFAULT 0 NOT NULL;

ALTER TABLE "payment_settlements" ADD COLUMN "source" text DEFAULT 'upload' NOT NULL;
ALTER TABLE "payment_settlements" ADD CONSTRAINT "payment_settlements_source_check" CHECK ("source" IN ('upload', 'api'));
CREATE UNIQUE INDEX "payment_settlements_api_window_uniq" ON "payment_settlements" ("gateway_name", "cycle_start", "cycle_end") WHERE "source" = 'api';
