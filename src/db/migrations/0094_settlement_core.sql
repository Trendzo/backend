-- 0094: settlement core (Phase 2.2) — an order can be paid at most once, and the DB says so.
--
-- Until now a payout stored only totals: nothing linked an order to the payout that paid it, the
-- selector read `status = 'delivered'` (so closed orders were never paid), and overlapping
-- windows paid the same order twice. payout_orders makes "this order was paid by that payout" a
-- row with a PRIMARY KEY on order_id, so a second payment is impossible rather than unlikely.
--
-- calc_version separates the two eras: 1 = legacy payouts (computed by the old selector, their
-- columns are not decomposable), 2 = payouts built from payout_orders. The component-sum CHECKs
-- apply to version 2 only; legacy rows are explicitly out of scope rather than half-checked.

-- ── orders: money rules version + retailer-funded discount snapshot ──────────────────────────
-- Existing orders are version 1 and keep today's rule (every discount is reimbursed). Orders
-- placed after this migration are version 2 (a promotion's funded_by decides who pays).
ALTER TABLE "orders" ADD COLUMN "money_rules_version" smallint DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "money_rules_version" SET DEFAULT 2;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "retailer_funded_discount_paise" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_retailer_funded_discount_guard" CHECK (
  "retailer_funded_discount_paise" >= 0
  AND "retailer_funded_discount_paise" <= "retailer_promo_paise" + "platform_promo_paise" + "coupon_paise"
);
--> statement-breakpoint

ALTER TABLE "orders" ADD COLUMN "close_alert_notified_at" timestamp with time zone;
--> statement-breakpoint

-- ── payouts: every component of the net, as its own column ───────────────────────────────────
ALTER TABLE "payouts" ADD COLUMN "calc_version" smallint DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "payouts" ALTER COLUMN "calc_version" SET DEFAULT 2;
--> statement-breakpoint
ALTER TABLE "payouts" ADD COLUMN "fees_withheld_paise" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "payouts" ADD COLUMN "returned_items_paise" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "payouts" ADD COLUMN "store_cash_held_paise" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "payouts" ADD COLUMN "tcs_paise" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "payouts" ADD COLUMN "dispute_liabilities_paise" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "payouts" ADD COLUMN "recoveries_paise" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "payouts" ADD COLUMN "carried_in_paise" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "payouts" ADD COLUMN "carried_forward_paise" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- net_paise is what is wired (never negative); carried_forward_paise is the shortfall a negative
-- cycle hands to the next one. net - carried_forward is therefore the signed sum of components.
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_v2_net_components_guard" CHECK (
  "calc_version" < 2
  OR (
    "net_paise" >= 0
    AND "carried_forward_paise" >= 0
    AND ("net_paise" = 0 OR "carried_forward_paise" = 0)
    AND "net_paise" - "carried_forward_paise" =
        "gross_paise" - "fees_withheld_paise" - "returned_items_paise" + "discount_reimbursement_paise"
        - "store_cash_held_paise" - "commission_paise" - "commission_tax_paise" - "tcs_paise"
        - "refunds_held_paise" - "dispute_hold_paise" + "adjustments_paise"
        + "dispute_liabilities_paise" - "recoveries_paise" - "carried_in_paise"
  )
);
--> statement-breakpoint
-- One live payout per (store, cycle end). A failed or superseded or cancelled payout does not
-- hold the slot, so a retry can reuse the cycle end. Legacy rows are excluded: they may already
-- contain duplicates, which the reconstruction step reports instead of the index rejecting.
CREATE UNIQUE INDEX "payouts_store_cycle_end_live_uniq" ON "payouts" ("store_id", "cycle_end")
  WHERE "calc_version" >= 2 AND "status" NOT IN ('failed', 'superseded', 'cancelled');
--> statement-breakpoint
-- A failed payout can be retried once.
CREATE UNIQUE INDEX "payouts_previous_payout_uniq" ON "payouts" ("previous_payout_id")
  WHERE "previous_payout_id" IS NOT NULL AND "calc_version" >= 2;
--> statement-breakpoint

-- ── payout_orders: which payout paid which order ─────────────────────────────────────────────
CREATE TABLE "payout_orders" (
  "order_id" text PRIMARY KEY NOT NULL REFERENCES "orders"("id"),
  "payout_id" text NOT NULL REFERENCES "payouts"("id"),
  "store_id" text NOT NULL REFERENCES "retailer_stores"("id"),
  "calc_version" smallint DEFAULT 2 NOT NULL,
  "gross_paise" bigint NOT NULL,
  "fees_withheld_paise" bigint DEFAULT 0 NOT NULL,
  "returned_items_paise" bigint DEFAULT 0 NOT NULL,
  "reimbursement_paise" bigint DEFAULT 0 NOT NULL,
  "store_cash_held_paise" bigint DEFAULT 0 NOT NULL,
  "commission_paise" bigint DEFAULT 0 NOT NULL,
  "commission_tax_paise" bigint DEFAULT 0 NOT NULL,
  "tcs_paise" bigint DEFAULT 0 NOT NULL,
  "refunds_paise" bigint DEFAULT 0 NOT NULL,
  "net_paise" bigint NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "payout_orders_v2_net_guard" CHECK (
    "calc_version" < 2
    OR "net_paise" =
       "gross_paise" - "fees_withheld_paise" - "returned_items_paise" + "reimbursement_paise"
       - "store_cash_held_paise" - "commission_paise" - "commission_tax_paise" - "tcs_paise"
       - "refunds_paise"
  )
);
--> statement-breakpoint
CREATE INDEX "payout_orders_payout_idx" ON "payout_orders" ("payout_id");
--> statement-breakpoint
CREATE INDEX "payout_orders_store_idx" ON "payout_orders" ("store_id");
--> statement-breakpoint

-- ── configuration ────────────────────────────────────────────────────────────────────────────
-- Cut-over: only orders DELIVERED at or after this instant are paid automatically. Every earlier
-- order was (or should have been) paid by the old selector, so it settles only through the
-- reconstruction / owed-list path. Deploy rule: run no payout between this migration and the new
-- code going live. ON CONFLICT keeps the first value if the migration is ever replayed.
INSERT INTO "platform_config" ("key", "value", "description")
VALUES (
  'settlement_cutover_at',
  to_jsonb(to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  'Orders delivered at/after this instant are paid automatically once closed. Set by migration 0094; do not edit.'
)
ON CONFLICT ("key") DO NOTHING;
--> statement-breakpoint
-- The auto-close delay is derived from the return window in code (RETURN_WINDOW_DAYS + grace);
-- a separate knob could only drift below it.
DELETE FROM "platform_config" WHERE "key" = 'order_close_after_days';
