-- Buy side: suppliers, their bills, and goods sent back. A posted bill is a record: it moves stock and cost
-- once, is never edited, and is corrected by a purchase return (goods) or a void (an expense).

-- Lets a bill line require that its variant belongs to the bill's store.
ALTER TABLE "variants" ADD CONSTRAINT "variants_store_id_uq" UNIQUE ("store_id", "id");
--> statement-breakpoint

CREATE TABLE "suppliers" (
  "id" text PRIMARY KEY,
  "store_id" text NOT NULL REFERENCES "retailer_stores"("id"),
  "name" text NOT NULL,
  "gstin" text,
  "state_code" text NOT NULL,
  "phone" text,
  "address" text,
  "credit_days" integer NOT NULL DEFAULT 0,
  "opening_balance_paise" bigint NOT NULL DEFAULT 0,
  "archived_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "suppliers_store_id_uq" UNIQUE ("store_id", "id"),
  CONSTRAINT "suppliers_gstin_state_guard" CHECK ("gstin" IS NULL OR substr("gstin", 1, 2) = "state_code"),
  CONSTRAINT "suppliers_amount_guard" CHECK ("credit_days" >= 0 AND "opening_balance_paise" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "suppliers_store_gstin_uq" ON "suppliers" ("store_id", "gstin") WHERE "gstin" IS NOT NULL;
--> statement-breakpoint

CREATE TABLE "purchase_bills" (
  "id" text PRIMARY KEY,
  "store_id" text NOT NULL REFERENCES "retailer_stores"("id"),
  "supplier_id" text,
  -- The supplier as they were when the bill was posted: later edits must not rewrite the register.
  "supplier_name" text,
  "supplier_gstin" text,
  "status" text NOT NULL DEFAULT 'draft',
  "supplier_bill_no" text,
  "bill_no_norm" text,
  "bill_date" text,
  "due_date" text,
  "fiscal_year" text,
  "tax_split" text NOT NULL DEFAULT 'intra_state',
  "reverse_charge" boolean NOT NULL DEFAULT false,
  "taxable_paise" bigint NOT NULL DEFAULT 0,
  "cgst_paise" bigint NOT NULL DEFAULT 0,
  "sgst_paise" bigint NOT NULL DEFAULT 0,
  "igst_paise" bigint NOT NULL DEFAULT 0,
  "cess_paise" bigint NOT NULL DEFAULT 0,
  "round_off_paise" bigint NOT NULL DEFAULT 0,
  "total_paise" bigint NOT NULL DEFAULT 0,
  "payable_paise" bigint NOT NULL DEFAULT 0,
  "attachment_id" text,
  "note" text,
  "client_key" text,
  "created_by" text NOT NULL,
  "posted_by" text,
  "posted_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "purchase_bills_store_id_uq" UNIQUE ("store_id", "id"),
  CONSTRAINT "purchase_bills_supplier_fk" FOREIGN KEY ("store_id", "supplier_id") REFERENCES "suppliers"("store_id", "id"),
  CONSTRAINT "purchase_bills_attachment_fk" FOREIGN KEY ("store_id", "attachment_id") REFERENCES "finance_attachments"("store_id", "id"),
  CONSTRAINT "purchase_bills_status_guard" CHECK ("status" IN ('draft', 'posted', 'reversed', 'voided', 'cancelled')),
  CONSTRAINT "purchase_bills_split_guard" CHECK ("tax_split" IN ('intra_state', 'inter_state')),
  -- A draft may be a bare photo; a posted bill is complete, and a supplier's bill carries its number.
  CONSTRAINT "purchase_bills_posted_guard" CHECK (
    "status" NOT IN ('posted', 'reversed', 'voided')
    OR ("bill_date" IS NOT NULL AND "fiscal_year" IS NOT NULL AND "posted_at" IS NOT NULL
        AND ("supplier_id" IS NULL OR "bill_no_norm" IS NOT NULL))
  ),
  -- No supplier, no GST.
  CONSTRAINT "purchase_bills_unregistered_guard" CHECK (
    "supplier_id" IS NOT NULL OR ("cgst_paise" = 0 AND "sgst_paise" = 0 AND "igst_paise" = 0 AND "cess_paise" = 0)
  ),
  CONSTRAINT "purchase_bills_total_guard" CHECK (
    "total_paise" = "taxable_paise" + "cgst_paise" + "sgst_paise" + "igst_paise" + "cess_paise" + "round_off_paise"
    AND abs("round_off_paise") <= 100
    -- Under reverse charge the store pays the tax to the government, not to the supplier.
    AND "payable_paise" = CASE WHEN "reverse_charge" THEN "taxable_paise" + "round_off_paise" ELSE "total_paise" END
    AND "payable_paise" >= 0
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_bills_supplier_no_uq" ON "purchase_bills" ("store_id", "supplier_id", "bill_no_norm", "fiscal_year")
  WHERE "status" IN ('draft', 'posted') AND "bill_no_norm" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_bills_client_key_uq" ON "purchase_bills" ("store_id", "client_key") WHERE "client_key" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "purchase_bills_store_date_idx" ON "purchase_bills" ("store_id", "bill_date");
--> statement-breakpoint

CREATE TABLE "purchase_bill_lines" (
  "id" text PRIMARY KEY,
  "store_id" text NOT NULL,
  "bill_id" text NOT NULL,
  "position" integer NOT NULL,
  "variant_id" text,
  "expense_category" text,
  "description" text NOT NULL,
  "hsn" text,
  "qty" integer NOT NULL,
  "unit_cost_paise" bigint NOT NULL,
  "discount_paise" bigint NOT NULL DEFAULT 0,
  "taxable_paise" bigint NOT NULL,
  "rate_bp" integer,
  "cgst_paise" bigint NOT NULL DEFAULT 0,
  "sgst_paise" bigint NOT NULL DEFAULT 0,
  "igst_paise" bigint NOT NULL DEFAULT 0,
  "cess_paise" bigint NOT NULL DEFAULT 0,
  "itc_status" text NOT NULL DEFAULT 'eligible',
  CONSTRAINT "purchase_bill_lines_bill_fk" FOREIGN KEY ("store_id", "bill_id") REFERENCES "purchase_bills"("store_id", "id") ON DELETE CASCADE,
  -- NO ACTION: a billed variant cannot be hard-deleted (the API answers 409).
  CONSTRAINT "purchase_bill_lines_variant_fk" FOREIGN KEY ("store_id", "variant_id") REFERENCES "variants"("store_id", "id"),
  -- A line is either goods (a variant) or an expense (a category).
  CONSTRAINT "purchase_bill_lines_kind_guard" CHECK (("variant_id" IS NULL) <> ("expense_category" IS NULL)),
  CONSTRAINT "purchase_bill_lines_itc_guard" CHECK ("itc_status" IN ('eligible', 'ineligible', 'deferred')),
  CONSTRAINT "purchase_bill_lines_amount_guard" CHECK (
    "qty" > 0 AND "unit_cost_paise" >= 0 AND "discount_paise" >= 0 AND "rate_bp" >= 0
    AND "taxable_paise" = "qty" * "unit_cost_paise" - "discount_paise" AND "taxable_paise" >= 0
    AND "cgst_paise" >= 0 AND "sgst_paise" >= 0 AND "igst_paise" >= 0 AND "cess_paise" >= 0
  )
);
--> statement-breakpoint
CREATE INDEX "purchase_bill_lines_bill_idx" ON "purchase_bill_lines" ("bill_id");
--> statement-breakpoint
CREATE INDEX "purchase_bill_lines_variant_idx" ON "purchase_bill_lines" ("variant_id") WHERE "variant_id" IS NOT NULL;
--> statement-breakpoint

CREATE TABLE "purchase_returns" (
  "id" text PRIMARY KEY,
  "store_id" text NOT NULL,
  "bill_id" text NOT NULL,
  "number" text NOT NULL,
  "return_date" text NOT NULL,
  "supplier_note_no" text,
  "supplier_note_date" text,
  "reason" text,
  "taxable_paise" bigint NOT NULL,
  "cgst_paise" bigint NOT NULL,
  "sgst_paise" bigint NOT NULL,
  "igst_paise" bigint NOT NULL,
  "cess_paise" bigint NOT NULL,
  "total_paise" bigint NOT NULL,
  "payable_reduction_paise" bigint NOT NULL,
  "client_key" text,
  "created_by" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "purchase_returns_bill_fk" FOREIGN KEY ("store_id", "bill_id") REFERENCES "purchase_bills"("store_id", "id"),
  CONSTRAINT "purchase_returns_number_uq" UNIQUE ("store_id", "number"),
  CONSTRAINT "purchase_returns_amount_guard" CHECK ("payable_reduction_paise" >= 0 AND "total_paise" >= 0)
);
--> statement-breakpoint
CREATE INDEX "purchase_returns_bill_idx" ON "purchase_returns" ("bill_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_returns_client_key_uq" ON "purchase_returns" ("store_id", "client_key") WHERE "client_key" IS NOT NULL;
--> statement-breakpoint

CREATE TABLE "purchase_return_lines" (
  "id" text PRIMARY KEY,
  "return_id" text NOT NULL REFERENCES "purchase_returns"("id") ON DELETE CASCADE,
  "bill_line_id" text NOT NULL REFERENCES "purchase_bill_lines"("id"),
  "qty" integer NOT NULL,
  "taxable_paise" bigint NOT NULL,
  "cgst_paise" bigint NOT NULL,
  "sgst_paise" bigint NOT NULL,
  "igst_paise" bigint NOT NULL,
  "cess_paise" bigint NOT NULL,
  CONSTRAINT "purchase_return_lines_qty_guard" CHECK ("qty" > 0)
);
--> statement-breakpoint
CREATE INDEX "purchase_return_lines_line_idx" ON "purchase_return_lines" ("bill_line_id");
--> statement-breakpoint

-- Lines of a bill that has left draft are frozen.
CREATE FUNCTION closetx_freeze_bill_lines() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  bill_status text;
BEGIN
  SELECT status INTO bill_status FROM purchase_bills
    WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.bill_id ELSE NEW.bill_id END FOR UPDATE;
  IF bill_status IS NOT NULL AND bill_status <> 'draft' THEN
    RAISE EXCEPTION 'purchase bill lines are frozen once the bill is %', bill_status USING ERRCODE = 'check_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
--> statement-breakpoint
CREATE TRIGGER "purchase_bill_lines_freeze" BEFORE INSERT OR UPDATE OR DELETE ON "purchase_bill_lines"
  FOR EACH ROW EXECUTE FUNCTION closetx_freeze_bill_lines();
--> statement-breakpoint

-- And so is the bill itself: after posting, only posted -> reversed or voided.
CREATE FUNCTION closetx_freeze_bill() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'draft' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'posted' AND NEW.status IN ('reversed', 'voided')
     AND to_jsonb(NEW) - 'status' - 'updated_at' = to_jsonb(OLD) - 'status' - 'updated_at' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'purchase bill % is frozen', OLD.id USING ERRCODE = 'check_violation';
END $$;
--> statement-breakpoint
CREATE TRIGGER "purchase_bills_freeze" BEFORE UPDATE OR DELETE ON "purchase_bills"
  FOR EACH ROW EXECUTE FUNCTION closetx_freeze_bill();
--> statement-breakpoint

-- No more of a line goes back than came in. The bill is locked, so concurrent returns cannot both pass.
CREATE FUNCTION closetx_guard_return_qty() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  billed integer;
  returned bigint;
BEGIN
  PERFORM 1 FROM purchase_bills b JOIN purchase_bill_lines l ON l.bill_id = b.id
    WHERE l.id = NEW.bill_line_id FOR UPDATE OF b;
  SELECT qty INTO billed FROM purchase_bill_lines WHERE id = NEW.bill_line_id;
  SELECT coalesce(sum(qty), 0) INTO returned FROM purchase_return_lines WHERE bill_line_id = NEW.bill_line_id;
  IF returned > billed THEN
    RAISE EXCEPTION 'returned quantity % exceeds billed quantity %', returned, billed USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER "purchase_return_lines_qty_guard_trg" AFTER INSERT ON "purchase_return_lines"
  FOR EACH ROW EXECUTE FUNCTION closetx_guard_return_qty();
