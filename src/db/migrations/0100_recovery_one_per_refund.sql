-- 0100: a refund is recovered from the retailer at most once (the planner is also idempotent in code;
-- this is the database backstop against two roll-ups of the same refund racing).
CREATE UNIQUE INDEX "post_payout_recoveries_refund_uniq" ON "post_payout_recoveries" ("refund_id");
