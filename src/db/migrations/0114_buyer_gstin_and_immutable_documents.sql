-- A business buyer can ask for a B2B invoice: their GSTIN is kept on the order and printed on the invoice.
ALTER TABLE "orders" ADD COLUMN "buyer_gstin" text;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_buyer_gstin_shape" CHECK ("orders"."buyer_gstin" IS NULL OR "orders"."buyer_gstin" ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$');--> statement-breakpoint
-- An issued tax document is never edited or deleted: a mistake is corrected by a credit note and a new document.
-- Only the rendered file (pdf_key / pdf_url) and the invoice status may change after issue.
CREATE FUNCTION document_immutable_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION '% rows are never deleted: issue a credit note instead', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
  END IF;
  IF (to_jsonb(NEW) - 'pdf_key' - 'pdf_url' - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'pdf_key' - 'pdf_url' - 'status') THEN
    RAISE EXCEPTION '% rows are never edited once issued: issue a credit note instead', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER invoices_immutable_trg BEFORE UPDATE OR DELETE ON "invoices" FOR EACH ROW EXECUTE FUNCTION document_immutable_guard();--> statement-breakpoint
CREATE TRIGGER credit_notes_immutable_trg BEFORE UPDATE OR DELETE ON "credit_notes" FOR EACH ROW EXECUTE FUNCTION document_immutable_guard();--> statement-breakpoint
CREATE TRIGGER invoice_lines_immutable_trg BEFORE UPDATE OR DELETE ON "invoice_lines" FOR EACH ROW EXECUTE FUNCTION document_immutable_guard();--> statement-breakpoint
-- Manual issuance has its own permission (it was borrowed from the retired numbering editor): keep any override.
UPDATE "sub_role_permission_overrides" SET "action" = 'invoicing.issue' WHERE "action" = 'invoicing.numbering.edit';--> statement-breakpoint
CREATE TRIGGER credit_note_lines_immutable_trg BEFORE UPDATE OR DELETE ON "credit_note_lines" FOR EACH ROW EXECUTE FUNCTION document_immutable_guard();
