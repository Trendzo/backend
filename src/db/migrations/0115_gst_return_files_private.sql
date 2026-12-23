-- One file per return per month. Regenerating a return replaces its file; it never adds a second row.
DELETE FROM "gst_return_files" a USING "gst_return_files" b
  WHERE a."period" = b."period" AND a."kind" = b."kind"
    AND (a."created_at" < b."created_at" OR (a."created_at" = b."created_at" AND a."id" < b."id"));--> statement-breakpoint
-- GSTR-3B was never built (the endpoint answered 501): no row of that kind can hold a file.
DELETE FROM "gst_return_files" WHERE "kind" = 'gstr3b';--> statement-breakpoint
-- A return is private to the admins who may generate it: it is stored under a key and read through a signed link,
-- not through a public URL. A file written under the old scheme has no key, so it must be generated again.
ALTER TABLE "gst_return_files" ADD COLUMN "file_key" text;--> statement-breakpoint
UPDATE "gst_return_files" SET "status" = 'failed' WHERE "status" = 'ready';--> statement-breakpoint
ALTER TABLE "gst_return_files" DROP COLUMN "download_url";--> statement-breakpoint
DROP INDEX "gst_return_files_period_kind_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "gst_return_files_period_kind_uq" ON "gst_return_files" USING btree ("period","kind");--> statement-breakpoint
-- "ready" means there is a file to download.
ALTER TABLE "gst_return_files" ADD CONSTRAINT "gst_return_files_ready_has_file" CHECK ("gst_return_files"."status" <> 'ready' OR "gst_return_files"."file_key" IS NOT NULL);
