-- What each sold unit had cost when it was sold. No row means the cost was not known then.
CREATE TABLE "order_item_costs" (
  "order_item_id" text PRIMARY KEY REFERENCES "order_items"("id") ON DELETE CASCADE,
  "unit_cost_paise" bigint NOT NULL,
  CONSTRAINT "order_item_costs_amount_guard" CHECK ("unit_cost_paise" >= 0)
);
--> statement-breakpoint
CREATE TABLE "pos_sale_item_costs" (
  "pos_sale_item_id" text PRIMARY KEY REFERENCES "pos_sale_items"("id") ON DELETE CASCADE,
  "unit_cost_paise" bigint NOT NULL,
  CONSTRAINT "pos_sale_item_costs_amount_guard" CHECK ("unit_cost_paise" >= 0)
);
