-- 0089: Retailer "auto-accept orders" switch.
--
-- When true, a paid order routed to this store is accepted immediately by the
-- platform (routing -> accepted, actor 'system', reason 'auto_accepted') instead of
-- waiting out the manual acceptance window. Off by default; per-store, retailer-owned.
ALTER TABLE "retailer_stores" ADD COLUMN IF NOT EXISTS "auto_accept_orders" boolean DEFAULT false NOT NULL;
