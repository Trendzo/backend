-- 0126 (Phase 7): repaying a driver the cash he paid out of pocket is a keyed, attributed ledger entry.
-- (The 'reimbursement' enum value itself was added in 0121, in its own file.)
ALTER TABLE "driver_cash_ledger" ADD COLUMN "reimbursement_key" text;--> statement-breakpoint
ALTER TABLE "driver_cash_ledger" ADD COLUMN "recorded_by_admin_id" text;--> statement-breakpoint
ALTER TABLE "driver_cash_ledger" ADD CONSTRAINT "driver_cash_ledger_recorded_by_admin_id_admin_accounts_id_fk" FOREIGN KEY ("recorded_by_admin_id") REFERENCES "public"."admin_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "driver_cash_ledger_reimbursement_key_idx" ON "driver_cash_ledger" USING btree ("reimbursement_key") WHERE "driver_cash_ledger"."entry_kind" = 'reimbursement' AND "driver_cash_ledger"."reimbursement_key" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "driver_cash_ledger" ADD CONSTRAINT "driver_cash_ledger_reimbursement_attributed" CHECK ("driver_cash_ledger"."entry_kind" <> 'reimbursement' OR ("driver_cash_ledger"."reimbursement_key" IS NOT NULL AND "driver_cash_ledger"."recorded_by_admin_id" IS NOT NULL));
