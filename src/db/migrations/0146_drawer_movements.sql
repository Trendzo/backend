-- Cash that enters or leaves the drawer for something other than a sale or a refund. Part of the day's
-- expected cash, so it hangs off the day session.
ALTER TABLE "pos_day_sessions" ADD CONSTRAINT "pos_day_sessions_store_id_uq" UNIQUE ("store_id", "id");
--> statement-breakpoint
CREATE TABLE "drawer_movements" (
  "id" text PRIMARY KEY,
  "store_id" text NOT NULL,
  "day_session_id" text NOT NULL,
  "direction" text NOT NULL,
  "amount_paise" integer NOT NULL,
  "reason" text NOT NULL,
  "ref_kind" text,
  "ref_id" text,
  "note" text,
  "client_key" text,
  "created_by" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "drawer_movements_session_fk" FOREIGN KEY ("store_id", "day_session_id")
    REFERENCES "pos_day_sessions"("store_id", "id") ON DELETE CASCADE,
  CONSTRAINT "drawer_movements_direction_guard" CHECK ("direction" IN ('in', 'out')),
  CONSTRAINT "drawer_movements_reason_guard" CHECK ("reason" IN ('float_top_up', 'safe_drop', 'expense', 'supplier_payment', 'other')),
  CONSTRAINT "drawer_movements_amount_guard" CHECK ("amount_paise" > 0)
);
--> statement-breakpoint
CREATE INDEX "drawer_movements_session_idx" ON "drawer_movements" ("day_session_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "drawer_movements_client_key_uq" ON "drawer_movements" ("store_id", "client_key") WHERE "client_key" IS NOT NULL;
