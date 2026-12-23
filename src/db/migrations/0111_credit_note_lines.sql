-- Credit notes are built from the invoice lines they reverse. A note records which lines (and how much of
-- each), its totals are the sum of those lines, and the database refuses to credit a line more than once
-- over (quantity, taxable value or any tax head), across all notes.
ALTER TABLE "credit_notes" ADD COLUMN "cgst_reversed_paise" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_notes" ADD COLUMN "sgst_reversed_paise" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_notes" ADD COLUMN "igst_reversed_paise" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_notes" ADD CONSTRAINT "credit_notes_money_guard" CHECK ("credit_notes"."calc_version" < 2 OR (
        "credit_notes"."tax_reversed_paise" = "credit_notes"."cgst_reversed_paise" + "credit_notes"."sgst_reversed_paise" + "credit_notes"."igst_reversed_paise"
        AND "credit_notes"."grand_total_reversed_paise" = "credit_notes"."subtotal_reversed_paise" + "credit_notes"."tax_reversed_paise"
      ));--> statement-breakpoint
CREATE TABLE "credit_note_lines" (
	"id" text PRIMARY KEY NOT NULL,
	"credit_note_id" text NOT NULL,
	"invoice_line_id" text NOT NULL,
	"qty" integer NOT NULL,
	"taxable_value_paise" integer NOT NULL,
	"cgst_paise" integer DEFAULT 0 NOT NULL,
	"sgst_paise" integer DEFAULT 0 NOT NULL,
	"igst_paise" integer DEFAULT 0 NOT NULL,
	"line_total_paise" integer NOT NULL,
	CONSTRAINT "credit_note_lines_math_guard" CHECK ("credit_note_lines"."qty" >= 0 AND "credit_note_lines"."taxable_value_paise" >= 0
        AND "credit_note_lines"."line_total_paise" = "credit_note_lines"."taxable_value_paise" + "credit_note_lines"."cgst_paise" + "credit_note_lines"."sgst_paise" + "credit_note_lines"."igst_paise")
);--> statement-breakpoint
ALTER TABLE "credit_note_lines" ADD CONSTRAINT "credit_note_lines_credit_note_id_credit_notes_id_fk" FOREIGN KEY ("credit_note_id") REFERENCES "public"."credit_notes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_note_lines" ADD CONSTRAINT "credit_note_lines_invoice_line_id_invoice_lines_id_fk" FOREIGN KEY ("invoice_line_id") REFERENCES "public"."invoice_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "credit_note_lines_note_line_uniq" ON "credit_note_lines" USING btree ("credit_note_id","invoice_line_id");--> statement-breakpoint
CREATE INDEX "credit_note_lines_invoice_line_idx" ON "credit_note_lines" USING btree ("invoice_line_id");--> statement-breakpoint
-- A plain (not constraint) trigger: it keeps the cross-row rule that no CHECK can express. The invoice line row
-- is locked first so two notes crediting the same line cannot both pass.
CREATE FUNCTION credit_note_lines_guard() RETURNS trigger AS $$
DECLARE
  il invoice_lines%ROWTYPE;
  used RECORD;
BEGIN
  SELECT * INTO il FROM invoice_lines WHERE id = NEW.invoice_line_id FOR UPDATE;
  SELECT COALESCE(SUM(qty), 0) AS qty, COALESCE(SUM(taxable_value_paise), 0) AS taxable,
         COALESCE(SUM(cgst_paise), 0) AS cgst, COALESCE(SUM(sgst_paise), 0) AS sgst, COALESCE(SUM(igst_paise), 0) AS igst
    INTO used FROM credit_note_lines WHERE invoice_line_id = NEW.invoice_line_id;
  IF used.qty > il.qty OR used.taxable > il.taxable_value_paise OR used.cgst > il.cgst_paise
     OR used.sgst > il.sgst_paise OR used.igst > il.igst_paise THEN
    RAISE EXCEPTION 'credit notes would reverse more than invoice line % carries', NEW.invoice_line_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER credit_note_lines_guard_trg AFTER INSERT ON "credit_note_lines"
  FOR EACH ROW EXECUTE FUNCTION credit_note_lines_guard();
