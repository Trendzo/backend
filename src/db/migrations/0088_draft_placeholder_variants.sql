-- A draft listing now owns a placeholder default variant priced 0 so it is never
-- variant-less. Publishing still requires every active variant to have price > 0
-- (product-readiness.ts); sales/checkout paths already require an active listing.
-- Hand-authored (schema drift: do not db:generate).
ALTER TABLE variants DROP CONSTRAINT IF EXISTS variants_stock_guard;
--> statement-breakpoint
ALTER TABLE variants ADD CONSTRAINT variants_stock_guard CHECK (stock >= 0 AND reserved >= 0 AND reserved <= stock AND price_paise >= 0);
