-- 0140 (Phase 9): CA export pack. Additive only, so the running image keeps working while this is applied.
ALTER TABLE "product_listings" ADD COLUMN "uqc" text;
--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD COLUMN "uqc" text;
--> statement-breakpoint
ALTER TABLE "retailer_stores" ADD COLUMN "gst_filing_frequency" text DEFAULT 'monthly' NOT NULL;
--> statement-breakpoint
ALTER TABLE "retailer_stores" ADD CONSTRAINT "retailer_stores_gst_filing_frequency" CHECK ("retailer_stores"."gst_filing_frequency" IN ('monthly', 'quarterly'));
--> statement-breakpoint
CREATE TABLE "export_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"store_id" text,
	"period" text NOT NULL,
	"files" jsonb NOT NULL,
	"generated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "export_runs" ADD CONSTRAINT "export_runs_store_id_retailer_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."retailer_stores"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "export_runs_store_idx" ON "export_runs" USING btree ("store_id","created_at");
