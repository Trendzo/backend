-- 0095: settlement exceptions (Phase 2.3) — history that cannot be proven is reported, never guessed.
--
-- Legacy payouts stored only totals, so which orders each one paid has to be reconstructed. When
-- a payout's reconstructed orders do not add up to its recorded gross, or one order turns out to
-- have been paid by two payouts, a row lands here for an admin to resolve. Nothing here pays or
-- claims anything by itself.
CREATE TABLE "settlement_exceptions" (
  "id" text PRIMARY KEY NOT NULL,
  "kind" text NOT NULL,
  "payout_id" text NOT NULL REFERENCES "payouts"("id"),
  "store_id" text NOT NULL REFERENCES "retailer_stores"("id"),
  "expected_paise" bigint NOT NULL,
  "found_paise" bigint NOT NULL,
  "order_ids" jsonb NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "resolution_note" text,
  "resolved_by" text,
  "resolved_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "settlement_exceptions_kind_guard" CHECK ("kind" IN ('reconstruction_mismatch', 'duplicate_payment')),
  CONSTRAINT "settlement_exceptions_status_guard" CHECK (
    ("status" = 'open' AND "resolved_at" IS NULL)
    OR ("status" = 'resolved' AND "resolved_at" IS NOT NULL AND "resolution_note" IS NOT NULL)
  )
);
--> statement-breakpoint
-- Re-running the reconstruction reports each problem once.
CREATE UNIQUE INDEX "settlement_exceptions_kind_payout_uniq" ON "settlement_exceptions" ("kind", "payout_id");
--> statement-breakpoint
CREATE INDEX "settlement_exceptions_store_status_idx" ON "settlement_exceptions" ("store_id", "status");
