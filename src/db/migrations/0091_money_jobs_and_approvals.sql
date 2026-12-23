-- 0091: finance foundations (Phase 1) — transactional outbox + maker-checker approvals.
--
-- money_jobs: post-commit money work (PDF, invoices, gateway refund legs, loyalty,
-- notifications) queued in the SAME transaction as the change that needs it, run by one
-- leader-locked worker with backoff and a dead-letter state. UNIQUE(kind, subject_id) makes
-- enqueueing idempotent.
--
-- money_approvals: a second admin must approve a money action above its threshold. The
-- approver-is-not-the-requester rule is a CHECK, and at most one live approval exists per
-- (kind, subject).
DO $$ BEGIN
  CREATE TYPE "public"."money_job_status" AS ENUM('pending', 'running', 'succeeded', 'dead');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "public"."money_approval_status" AS ENUM('pending', 'approved', 'rejected', 'expired', 'consumed', 'withdrawn');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "money_jobs" (
  "id" text PRIMARY KEY NOT NULL,
  "kind" text NOT NULL,
  "subject_id" text NOT NULL,
  "payload" jsonb,
  "status" "money_job_status" DEFAULT 'pending' NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "max_attempts" integer DEFAULT 8 NOT NULL,
  "next_run_at" timestamp with time zone DEFAULT now() NOT NULL,
  "locked_at" timestamp with time zone,
  "last_error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "completed_at" timestamp with time zone,
  CONSTRAINT "money_jobs_attempts_check" CHECK ("money_jobs"."attempts" >= 0 AND "money_jobs"."max_attempts" >= 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "money_jobs_kind_subject_uq" ON "money_jobs" USING btree ("kind","subject_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "money_jobs_due_idx" ON "money_jobs" USING btree ("next_run_at") WHERE "money_jobs"."status" = 'pending';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "money_jobs_attention_idx" ON "money_jobs" USING btree ("status","updated_at") WHERE "money_jobs"."status" IN ('running', 'dead');
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "money_approvals" (
  "id" text PRIMARY KEY NOT NULL,
  "kind" text NOT NULL,
  "subject_id" text NOT NULL,
  "payload" jsonb NOT NULL,
  "payload_hash" text NOT NULL,
  "amount_paise" bigint NOT NULL,
  "status" "money_approval_status" DEFAULT 'pending' NOT NULL,
  "requested_by" text NOT NULL,
  "request_reason" text NOT NULL,
  "decided_by" text,
  "decision_note" text,
  "decided_at" timestamp with time zone,
  "expires_at" timestamp with time zone NOT NULL,
  "consumed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "money_approvals_maker_checker_check" CHECK ("money_approvals"."decided_by" IS NULL OR "money_approvals"."decided_by" <> "money_approvals"."requested_by"),
  CONSTRAINT "money_approvals_amount_check" CHECK ("money_approvals"."amount_paise" >= 0)
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "money_approvals" ADD CONSTRAINT "money_approvals_requested_by_admin_accounts_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."admin_accounts"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "money_approvals" ADD CONSTRAINT "money_approvals_decided_by_admin_accounts_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."admin_accounts"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "money_approvals_live_uq" ON "money_approvals" USING btree ("kind","subject_id") WHERE "money_approvals"."status" IN ('pending', 'approved');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "money_approvals_status_idx" ON "money_approvals" USING btree ("status","created_at");
