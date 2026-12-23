-- 0102: at most one shortfall entry per order (delivery is a single compare-and-swap, so this is the
-- database backstop). Disjoint from the 'collected' index: a shortfall row may share the order_id.
CREATE UNIQUE INDEX "driver_cash_ledger_shortfall_order_idx"
  ON "driver_cash_ledger" ("order_id")
  WHERE "entry_kind" = 'shortfall' AND "order_id" IS NOT NULL;
