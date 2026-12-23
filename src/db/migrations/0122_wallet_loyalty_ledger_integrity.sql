-- 0122 (Phase 7): every wallet and loyalty movement says who made it and carries one idempotency key; a closed
-- account's balance moves into its payout through the ledger; payouts record the bank reference; points do not expire.

-- ── wallet ledger: actor, idempotency key, link to the payout a closed account's balance went into ───────────────
ALTER TABLE "wallet_transactions" ADD COLUMN "actor_kind" text;--> statement-breakpoint
ALTER TABLE "wallet_transactions" ADD COLUMN "actor_id" text;--> statement-breakpoint
ALTER TABLE "wallet_transactions" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
ALTER TABLE "wallet_transactions" ADD COLUMN "ref_wallet_payout_id" text;--> statement-breakpoint
-- History predates the columns: it is marked as such, and gets a key that cannot collide with a real one.
UPDATE "wallet_transactions" SET "actor_kind" = 'legacy', "idempotency_key" = 'legacy:' || "id";--> statement-breakpoint
ALTER TABLE "wallet_transactions" ALTER COLUMN "actor_kind" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "wallet_transactions" ALTER COLUMN "idempotency_key" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "wallet_transactions_wallet_idem_idx" ON "wallet_transactions" USING btree ("wallet_id","idempotency_key");--> statement-breakpoint
ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_actor" CHECK ("wallet_transactions"."actor_kind" IN ('system','legacy') OR ("wallet_transactions"."actor_kind" IN ('admin','consumer') AND "wallet_transactions"."actor_id" IS NOT NULL));--> statement-breakpoint

-- ── loyalty ledger: the same, and no expiry column (points never expire) ─────────────────────────────────────────
ALTER TABLE "loyalty_transactions" ADD COLUMN "actor_kind" text;--> statement-breakpoint
ALTER TABLE "loyalty_transactions" ADD COLUMN "actor_id" text;--> statement-breakpoint
ALTER TABLE "loyalty_transactions" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
UPDATE "loyalty_transactions" SET "actor_kind" = 'legacy', "idempotency_key" = 'legacy:' || "id";--> statement-breakpoint
ALTER TABLE "loyalty_transactions" ALTER COLUMN "actor_kind" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "loyalty_transactions" ALTER COLUMN "idempotency_key" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "loyalty_transactions" DROP COLUMN "expires_at";--> statement-breakpoint
CREATE UNIQUE INDEX "loyalty_transactions_consumer_idem_idx" ON "loyalty_transactions" USING btree ("consumer_id","idempotency_key");--> statement-breakpoint
ALTER TABLE "loyalty_transactions" ADD CONSTRAINT "loyalty_transactions_actor" CHECK ("loyalty_transactions"."actor_kind" IN ('system','legacy') OR ("loyalty_transactions"."actor_kind" IN ('admin','consumer') AND "loyalty_transactions"."actor_id" IS NOT NULL));--> statement-breakpoint

-- ── gift cards: the issuing request's key ────────────────────────────────────────────────────────────────────────
ALTER TABLE "gift_cards" ADD COLUMN "issue_key" text;--> statement-breakpoint
ALTER TABLE "gift_cards" ADD COLUMN "initial_paise" integer;--> statement-breakpoint
CREATE UNIQUE INDEX "gift_cards_issue_key_idx" ON "gift_cards" USING btree ("issue_key") WHERE "gift_cards"."issue_key" IS NOT NULL;--> statement-breakpoint

-- ── wallet payouts: bank reference, failure reason, one claimable payout per closed account ──────────────────────
ALTER TABLE "wallet_payouts" ADD COLUMN "utr" text;--> statement-breakpoint
ALTER TABLE "wallet_payouts" ADD COLUMN "failure_reason" text;--> statement-breakpoint
-- Repair rows written before these rules, so the constraints below cannot fail on production data.
-- 1. A payout already marked paid has no bank reference (the column did not exist): mark it LEGACY-<id>, which is
--    unique and recognisably not a real UTR, and take the creation time as the transfer time.
UPDATE "wallet_payouts" SET "utr" = 'LEGACY-' || "id", "disbursed_at" = COALESCE("disbursed_at", "created_at")
  WHERE "status" = 'paid' AND ("utr" IS NULL OR "disbursed_at" IS NULL);--> statement-breakpoint
-- 2. A payout with nothing in it moves no money and nothing references it yet (the ledger link is new): remove it.
DELETE FROM "wallet_payouts" WHERE "balance_paise" <= 0;--> statement-breakpoint
-- 3. A consumer can have one claimable payout. Fold duplicates into the oldest: sum of the balances, latest claim window.
UPDATE "wallet_payouts" p SET "balance_paise" = d."total", "claim_window_ends_at" = d."latest"
  FROM (
    SELECT "consumer_id", MIN("created_at") AS "oldest", SUM("balance_paise") AS "total", MAX("claim_window_ends_at") AS "latest"
    FROM "wallet_payouts" WHERE "status" = 'pending_claim' GROUP BY "consumer_id" HAVING COUNT(*) > 1
  ) d
  WHERE p."consumer_id" = d."consumer_id" AND p."status" = 'pending_claim' AND p."id" = (
    SELECT "id" FROM "wallet_payouts" WHERE "consumer_id" = d."consumer_id" AND "status" = 'pending_claim' ORDER BY "created_at", "id" LIMIT 1
  );--> statement-breakpoint
DELETE FROM "wallet_payouts" p WHERE p."status" = 'pending_claim' AND p."id" <> (
  SELECT "id" FROM "wallet_payouts" WHERE "consumer_id" = p."consumer_id" AND "status" = 'pending_claim' ORDER BY "created_at", "id" LIMIT 1
);--> statement-breakpoint
ALTER TABLE "wallet_payouts" ADD CONSTRAINT "wallet_payouts_balance_positive" CHECK ("wallet_payouts"."balance_paise" > 0);--> statement-breakpoint
ALTER TABLE "wallet_payouts" ADD CONSTRAINT "wallet_payouts_paid_has_utr" CHECK ("wallet_payouts"."status" <> 'paid' OR ("wallet_payouts"."utr" IS NOT NULL AND "wallet_payouts"."disbursed_at" IS NOT NULL));--> statement-breakpoint
CREATE UNIQUE INDEX "wallet_payouts_open_consumer_idx" ON "wallet_payouts" USING btree ("consumer_id") WHERE "wallet_payouts"."status" = 'pending_claim';--> statement-breakpoint
CREATE UNIQUE INDEX "wallet_payouts_utr_idx" ON "wallet_payouts" USING btree ("utr") WHERE "wallet_payouts"."utr" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_ref_wallet_payout_id_wallet_payouts_id_fk" FOREIGN KEY ("ref_wallet_payout_id") REFERENCES "public"."wallet_payouts"("id") ON DELETE no action ON UPDATE no action;
