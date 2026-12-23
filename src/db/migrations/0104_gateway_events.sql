-- 0104: webhook event ledger. Razorpay delivers at-least-once and retries any non-2xx for 24h, so the
-- receiver must be able to tell "seen and finished" (acknowledge, do nothing) from "seen but the
-- handler failed" (run it again). `processed_at` is set only after the handler succeeds.
CREATE TABLE "gateway_events" (
  "event_id" text PRIMARY KEY NOT NULL,
  "event" text NOT NULL,
  "received_at" timestamp with time zone DEFAULT now() NOT NULL,
  "processed_at" timestamp with time zone,
  "attempts" integer DEFAULT 1 NOT NULL,
  "last_error" text
);
CREATE INDEX "gateway_events_unprocessed_idx" ON "gateway_events" ("received_at") WHERE "processed_at" IS NULL;
