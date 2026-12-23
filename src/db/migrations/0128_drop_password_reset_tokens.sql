-- 0128 (Phase 7): there is no self-service password reset (a super admin issues a one-time password, shown once and
-- audited), so the table that held emailed reset codes has no writer. Rows were short-lived codes, already expired.
DROP TABLE IF EXISTS "password_reset_tokens";--> statement-breakpoint
DROP TYPE IF EXISTS "public"."password_reset_token_kind";
