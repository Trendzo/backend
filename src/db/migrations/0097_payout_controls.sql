-- 0097: payout controls (Phase 2.4c, g, h).
--
-- payout_holds.released_by_admin_id: who released the money (was never recorded).
-- Positive-amount CHECKs on holds and adjustments (the API already refused zero; the DB now does).
-- early_disbursement_requests: one request produces at most one payout (payout_id), and its amount
-- must be positive.
ALTER TABLE "payout_holds" ADD COLUMN "released_by_admin_id" text;
--> statement-breakpoint
ALTER TABLE "payout_holds" ADD CONSTRAINT "payout_holds_amount_positive" CHECK ("amount_paise" > 0);
--> statement-breakpoint
ALTER TABLE "payout_adjustments" ADD CONSTRAINT "payout_adjustments_amount_positive" CHECK ("amount_paise" > 0);
--> statement-breakpoint
ALTER TABLE "early_disbursement_requests" ADD COLUMN "payout_id" text REFERENCES "payouts"("id");
--> statement-breakpoint
ALTER TABLE "early_disbursement_requests" ADD CONSTRAINT "early_disbursement_amount_positive" CHECK ("amount_paise" > 0);
--> statement-breakpoint
CREATE UNIQUE INDEX "early_disbursement_payout_uniq" ON "early_disbursement_requests" ("payout_id") WHERE "payout_id" IS NOT NULL;
--> statement-breakpoint
-- One open early-disbursement request per store. Older duplicates (a race the old code allowed)
-- are closed before the index is built.
UPDATE "early_disbursement_requests" SET "status" = 'rejected', "decision_note" = 'Closed: duplicate open request'
WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id", row_number() OVER (PARTITION BY "store_id" ORDER BY "requested_at" DESC) AS rn
    FROM "early_disbursement_requests" WHERE "status" IN ('pending', 'approved')
  ) d WHERE d.rn > 1
);
--> statement-breakpoint
CREATE UNIQUE INDEX "early_disbursement_one_open_per_store" ON "early_disbursement_requests" ("store_id") WHERE "status" IN ('pending', 'approved');
