-- 0143 (Phase 11): the database writes the stock ledger, so no writer can be missed: not a new code path, not
-- raw SQL, and not the previous image during a deploy or after a rollback. Code only says WHY, through
-- transaction-local settings (see shared/inventory/stock-context.ts). Rows with by_db sum to variants.stock.
CREATE OR REPLACE FUNCTION closetx_record_stock() RETURNS trigger AS $$
DECLARE
  why text := nullif(current_setting('closetx.stock_reason', true), '');
BEGIN
  INSERT INTO inventory_adjustments
    (id, variant_id, delta, new_stock, reason, actor_kind, actor_id, ref_kind, ref_id, note, at, by_db)
  VALUES (
    'iadj_' || replace(gen_random_uuid()::text, '-', ''),
    NEW.id,
    CASE WHEN TG_OP = 'INSERT' THEN NEW.stock ELSE NEW.stock - OLD.stock END,
    NEW.stock,
    coalesce(why, CASE WHEN TG_OP = 'INSERT' THEN 'opening_balance' ELSE 'manual_edit' END)::inventory_adjustment_reason,
    coalesce(nullif(current_setting('closetx.stock_actor_kind', true), ''), 'system'),
    nullif(current_setting('closetx.stock_actor_id', true), ''),
    nullif(current_setting('closetx.stock_ref_kind', true), ''),
    nullif(current_setting('closetx.stock_ref_id', true), ''),
    nullif(current_setting('closetx.stock_note', true), ''),
    -- The wall clock, not now(): a transaction that waited for the row must not date its change before it.
    clock_timestamp(),
    true
  );
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
-- No stock may move between creating the triggers and counting the starting balances.
LOCK TABLE "variants" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
CREATE TRIGGER variants_stock_ledger_insert AFTER INSERT ON "variants"
  FOR EACH ROW EXECUTE FUNCTION closetx_record_stock();
--> statement-breakpoint
CREATE TRIGGER variants_stock_ledger_update AFTER UPDATE OF "stock" ON "variants"
  FOR EACH ROW WHEN (OLD.stock IS DISTINCT FROM NEW.stock) EXECUTE FUNCTION closetx_record_stock();
--> statement-breakpoint
INSERT INTO inventory_adjustments (id, variant_id, delta, new_stock, reason, actor_kind, note, at, by_db)
SELECT 'iadj_' || replace(gen_random_uuid()::text, '-', ''), v.id, v.stock, v.stock, 'opening_balance', 'system', 'ledger_start',
       clock_timestamp(), true
FROM variants v;
