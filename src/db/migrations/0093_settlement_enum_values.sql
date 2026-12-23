-- 0093: enum values the settlement rewrite (0094+) needs.
--
-- Kept in its own file on purpose: Postgres refuses to USE a value added by ALTER TYPE ... ADD
-- VALUE in the same transaction that added it, and the migration runner wraps each file in one
-- transaction. 0094 and later migrations may therefore use these values.
ALTER TYPE "public"."payout_status" ADD VALUE IF NOT EXISTS 'superseded';
--> statement-breakpoint
ALTER TYPE "public"."payout_status" ADD VALUE IF NOT EXISTS 'cancelled';
--> statement-breakpoint
ALTER TYPE "public"."early_disbursement_status" ADD VALUE IF NOT EXISTS 'executed';
--> statement-breakpoint
ALTER TYPE "public"."payout_adjustment_kind" ADD VALUE IF NOT EXISTS 'carry_forward';
