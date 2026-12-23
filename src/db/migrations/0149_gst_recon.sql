CREATE TABLE "gstr2b_imports" (
  "id" text PRIMARY KEY,
  "store_id" text NOT NULL REFERENCES "retailer_stores"("id"),
  "period" text NOT NULL,
  "source" text NOT NULL,
  "file_key" text NOT NULL,
  "sha256" text NOT NULL,
  "lines" jsonb NOT NULL,
  "skipped" jsonb NOT NULL,
  "imported_by" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "superseded_at" timestamptz,
  CONSTRAINT "gstr2b_imports_source_guard" CHECK ("source" IN ('json', 'xlsx'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "gstr2b_imports_current_uq" ON "gstr2b_imports" ("store_id", "period") WHERE "superseded_at" IS NULL;
--> statement-breakpoint
CREATE TABLE "itc_decisions" (
  "store_id" text NOT NULL REFERENCES "retailer_stores"("id"),
  "line_key" text NOT NULL,
  "link_kind" text,
  "link_id" text,
  "claim" text,
  "note" text,
  "decided_by" text NOT NULL,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "itc_decisions_store_id_line_key_pk" PRIMARY KEY ("store_id", "line_key"),
  CONSTRAINT "itc_decisions_link_guard" CHECK (("link_kind" IS NULL) = ("link_id" IS NULL)),
  CONSTRAINT "itc_decisions_claim_guard" CHECK ("claim" IS NULL OR "claim" IN ('portal', 'books', 'ineligible', 'deferred'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "itc_decisions_link_uq" ON "itc_decisions" ("store_id", "link_kind", "link_id") WHERE "link_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "itc_decisions_store_idx" ON "itc_decisions" ("store_id");
--> statement-breakpoint
CREATE TABLE "itc_filed_months" (
  "store_id" text NOT NULL REFERENCES "retailer_stores"("id"),
  "period" text NOT NULL,
  "claims" jsonb NOT NULL,
  "worksheet" jsonb NOT NULL,
  "filed_by" text NOT NULL,
  "filed_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "itc_filed_months_store_id_period_pk" PRIMARY KEY ("store_id", "period")
);
