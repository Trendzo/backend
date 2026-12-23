-- 0129 (Phase 8): the finance invariant checker's run log. One row per run; results are per-check counts and samples.
CREATE TABLE "finance_invariant_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"trigger" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone NOT NULL,
	"gated_violations" integer NOT NULL,
	"errored_checks" integer NOT NULL,
	"results" jsonb NOT NULL,
	CONSTRAINT "finance_invariant_runs_trigger" CHECK ("finance_invariant_runs"."trigger" IN ('schedule', 'manual', 'gate')),
	CONSTRAINT "finance_invariant_runs_counts" CHECK ("finance_invariant_runs"."gated_violations" >= 0 AND "finance_invariant_runs"."errored_checks" >= 0)
);
--> statement-breakpoint
CREATE INDEX "finance_invariant_runs_started_idx" ON "finance_invariant_runs" USING btree ("started_at");
