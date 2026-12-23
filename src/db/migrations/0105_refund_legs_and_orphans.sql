-- 0105: refund legs become a claimed state machine, and orphaned captures are keyed per payment row.
--
-- refund_disbursements: pending -> processing (claimed for a gateway call, or accepted and not yet final)
--   -> succeeded | failed. `claimed_at` lets a crashed worker's claim be reclaimed; `attempts` counts
--   gateway calls; failure_* keep why a leg failed.
-- gateway_capture_orphans: one row per (gateway payment, payment row), not per gateway payment. A group
--   checkout is ONE capture across N payment rows, and the old unique-on-the-payment-id kept only the
--   first orphaned child, so the refund covered one child's slice and the rest of the money stayed put.
--   `orphan_key` is `<gateway payment id>|<payment row id or empty>` — a plain column, so uniqueness
--   needs no expression index and a payment-less orphan (unknown gateway order) still dedupes.

ALTER TABLE "gateway_capture_orphans" ADD COLUMN "orphan_key" text;
UPDATE "gateway_capture_orphans" SET "orphan_key" = "gateway_payment_id" || '|' || COALESCE("payment_id", '');
ALTER TABLE "gateway_capture_orphans" ALTER COLUMN "orphan_key" SET NOT NULL;
DROP INDEX "gateway_capture_orphans_payment_ref_uniq";
CREATE UNIQUE INDEX "gateway_capture_orphans_key_uniq" ON "gateway_capture_orphans" ("orphan_key");
CREATE INDEX "gateway_capture_orphans_gateway_payment_idx" ON "gateway_capture_orphans" ("gateway_payment_id");
CREATE INDEX "gateway_capture_orphans_refund_ref_idx" ON "gateway_capture_orphans" ("gateway_refund_ref") WHERE "gateway_refund_ref" IS NOT NULL;

ALTER TABLE "refund_disbursements" ADD COLUMN "claimed_at" timestamp with time zone;
ALTER TABLE "refund_disbursements" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;
ALTER TABLE "refund_disbursements" ADD COLUMN "failure_code" text;
ALTER TABLE "refund_disbursements" ADD COLUMN "failure_message" text;
CREATE INDEX "refund_disbursements_processing_idx" ON "refund_disbursements" ("claimed_at") WHERE "status" = 'processing';

-- The lifecycle sweep that used to re-drive stalled gateway legs is removed (two executors racing the
-- same refund is how a customer is paid twice); the outbox is now the only retrier. Hand it every
-- gateway leg that is still waiting on its first attempt, so nothing stalled at deploy time is stranded.
-- (Successor legs, previous_disbursement_id IS NOT NULL, wait for an admin by design.)
INSERT INTO "money_jobs" ("id", "kind", "subject_id", "status", "attempts", "max_attempts", "next_run_at", "created_at", "updated_at")
SELECT 'mjb_' || replace(gen_random_uuid()::text, '-', ''), 'refund.tender_leg', "id", 'pending', 0, 8, now(), now(), now()
FROM "refund_disbursements"
WHERE "status" = 'pending' AND "destination" IN ('original_tender', 'manual_payout') AND "previous_disbursement_id" IS NULL
ON CONFLICT ("kind", "subject_id") DO NOTHING;
