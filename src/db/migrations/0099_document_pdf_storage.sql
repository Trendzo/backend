-- 0099: invoice / credit-note PDFs get a private, collision-free storage key (audit INV-C1).
--
-- PDFs used to be PUBLIC objects named after the human invoice number. Every legal entity
-- numbers from 00001, so two sellers' invoices shared one object: the later render overwrote
-- the earlier one and both rows pointed at it, readable by anyone with the URL.
-- New PDFs live at documents/{legal_entity_id}/{document_id}.pdf, private, read through
-- short-lived signed URLs; `pdf_key` holds that key.
ALTER TABLE "invoices" ADD COLUMN "pdf_key" text;
--> statement-breakpoint
ALTER TABLE "credit_notes" ADD COLUMN "pdf_key" text;
--> statement-breakpoint
-- A pdf_url shared by several rows is a collided object: its content belongs to at most one of
-- them and we cannot tell which. Withdraw those links so no one is shown another seller's
-- invoice; the documents are re-rendered into their own keys.
UPDATE "invoices" SET "pdf_url" = NULL
WHERE "pdf_url" IS NOT NULL AND "pdf_url" IN (
  SELECT "pdf_url" FROM "invoices" WHERE "pdf_url" IS NOT NULL GROUP BY "pdf_url" HAVING count(*) > 1
);
--> statement-breakpoint
UPDATE "credit_notes" SET "pdf_url" = NULL
WHERE "pdf_url" IS NOT NULL AND "pdf_url" IN (
  SELECT "pdf_url" FROM "credit_notes" WHERE "pdf_url" IS NOT NULL GROUP BY "pdf_url" HAVING count(*) > 1
);
