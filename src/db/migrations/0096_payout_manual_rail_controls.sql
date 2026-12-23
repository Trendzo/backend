-- 0096: manual bank-transfer controls (Phase 2.4e).
--
-- The payout rail is a manual bank transfer, so the bank reference (UTR) is the only proof money
-- moved. It is validated, unique across payouts (one transfer cannot settle two payouts), and a
-- payout that wired money cannot be marked complete without one. `statement_matched_at` records
-- that an imported bank statement line matched that UTR and amount. Fake `PAY-SIM-` ids are no
-- longer written (the old gateway_payout_id column keeps its legacy values, unread).
-- All checks cover calc_version >= 2 only; legacy rows keep whatever they were given.
ALTER TABLE "payouts" ADD COLUMN "statement_matched_at" timestamp with time zone;
--> statement-breakpoint
CREATE UNIQUE INDEX "payouts_bank_ref_uniq" ON "payouts" ("bank_confirmation_ref")
  WHERE "bank_confirmation_ref" IS NOT NULL AND "calc_version" >= 2;
--> statement-breakpoint
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_v2_bank_ref_guard" CHECK (
  "calc_version" < 2
  OR (
    ("bank_confirmation_ref" IS NULL OR "bank_confirmation_ref" ~ '^[A-Z0-9]{12,22}$')
    AND ("status" <> 'completed' OR "net_paise" = 0 OR "bank_confirmation_ref" IS NOT NULL)
  )
);
