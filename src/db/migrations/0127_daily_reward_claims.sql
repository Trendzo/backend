-- 0127 (Phase 7): daily reward claims, one per consumer per Indian calendar day.
CREATE TABLE "daily_reward_claims" (
	"consumer_id" text NOT NULL,
	"claim_date" date NOT NULL,
	"streak_count" integer NOT NULL,
	"points" integer NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "daily_reward_claims_pk" PRIMARY KEY("consumer_id","claim_date"),
	CONSTRAINT "daily_reward_claims_shape" CHECK ("daily_reward_claims"."streak_count" >= 1 AND "daily_reward_claims"."points" >= 0)
);
--> statement-breakpoint
ALTER TABLE "daily_reward_claims" ADD CONSTRAINT "daily_reward_claims_consumer_id_consumers_id_fk" FOREIGN KEY ("consumer_id") REFERENCES "public"."consumers"("id") ON DELETE no action ON UPDATE no action;
