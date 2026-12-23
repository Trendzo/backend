-- POS day session, enforced: every sale, return, exchange and void is stamped with the session of the store's IST
-- business date, and a closed session refuses new money events.
ALTER TABLE "pos_day_sessions" ADD COLUMN "unreconciled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD COLUMN "day_session_id" text;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD COLUMN "voided_by_account_id" text;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD CONSTRAINT "pos_sales_day_session_id_pos_day_sessions_id_fk" FOREIGN KEY ("day_session_id") REFERENCES "public"."pos_day_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD CONSTRAINT "pos_sales_voided_by_account_id_retailer_accounts_id_fk" FOREIGN KEY ("voided_by_account_id") REFERENCES "public"."retailer_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pos_sales_day_session_idx" ON "pos_sales" USING btree ("day_session_id");--> statement-breakpoint
-- Link the sales already rung to the session of the IST date they were completed on, where the store kept one.
UPDATE "pos_sales" s SET "day_session_id" = d."id"
  FROM "pos_day_sessions" d
 WHERE s."completed_at" IS NOT NULL
   AND d."store_id" = s."store_id"
   AND d."business_date" = to_char(s."completed_at" AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD');
