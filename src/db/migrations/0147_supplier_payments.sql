-- Money to (and back from) suppliers. A payment is allocated to bills; what is not allocated is an advance.
-- A wrong entry is voided, never edited away.
CREATE TABLE "supplier_payments" (
  "id" text PRIMARY KEY,
  "store_id" text NOT NULL REFERENCES "retailer_stores"("id"),
  "supplier_id" text,
  "direction" text NOT NULL DEFAULT 'out',
  "amount_paise" bigint NOT NULL,
  "method" text NOT NULL,
  "from_drawer" boolean NOT NULL DEFAULT false,
  "reference" text,
  "paid_date" text NOT NULL,
  -- Set when the payment was made together with a petty expense: voiding the expense voids it too.
  "expense_bill_id" text REFERENCES "purchase_bills"("id"),
  "voided_at" timestamp with time zone,
  "voided_by" text,
  "void_reason" text,
  "client_key" text,
  "created_by" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "supplier_payments_store_id_uq" UNIQUE ("store_id", "id"),
  CONSTRAINT "supplier_payments_supplier_fk" FOREIGN KEY ("store_id", "supplier_id") REFERENCES "suppliers"("store_id", "id"),
  CONSTRAINT "supplier_payments_direction_guard" CHECK ("direction" IN ('out', 'in')),
  CONSTRAINT "supplier_payments_method_guard" CHECK ("method" IN ('cash', 'upi', 'bank', 'cheque')),
  CONSTRAINT "supplier_payments_amount_guard" CHECK ("amount_paise" > 0),
  CONSTRAINT "supplier_payments_drawer_guard" CHECK (NOT "from_drawer" OR "method" = 'cash'),
  CONSTRAINT "supplier_payments_party_guard" CHECK ("supplier_id" IS NOT NULL OR "expense_bill_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX "supplier_payments_supplier_idx" ON "supplier_payments" ("store_id", "supplier_id", "paid_date");
--> statement-breakpoint
CREATE UNIQUE INDEX "supplier_payments_client_key_uq" ON "supplier_payments" ("store_id", "client_key") WHERE "client_key" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE "supplier_payment_allocations" (
  "payment_id" text NOT NULL,
  "bill_id" text NOT NULL,
  "store_id" text NOT NULL,
  "amount_paise" bigint NOT NULL,
  PRIMARY KEY ("payment_id", "bill_id"),
  CONSTRAINT "supplier_payment_allocations_payment_fk" FOREIGN KEY ("store_id", "payment_id") REFERENCES "supplier_payments"("store_id", "id"),
  CONSTRAINT "supplier_payment_allocations_bill_fk" FOREIGN KEY ("store_id", "bill_id") REFERENCES "purchase_bills"("store_id", "id"),
  CONSTRAINT "supplier_payment_allocations_amount_guard" CHECK ("amount_paise" > 0)
);
--> statement-breakpoint
CREATE INDEX "supplier_payment_allocations_bill_idx" ON "supplier_payment_allocations" ("bill_id");
--> statement-breakpoint
-- A bill is never paid beyond what is owed on it, nor a payment spent twice. The bill and payment are locked,
-- so two concurrent allocations cannot both pass.
CREATE FUNCTION closetx_guard_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  bill purchase_bills%ROWTYPE;
  pay supplier_payments%ROWTYPE;
BEGIN
  SELECT * INTO bill FROM purchase_bills WHERE id = NEW.bill_id FOR UPDATE;
  SELECT * INTO pay FROM supplier_payments WHERE id = NEW.payment_id FOR UPDATE;
  IF bill.status NOT IN ('posted', 'reversed') OR pay.voided_at IS NOT NULL OR pay.direction <> 'out'
     OR bill.supplier_id IS DISTINCT FROM pay.supplier_id THEN
    RAISE EXCEPTION 'payment % cannot be allocated to bill %', NEW.payment_id, NEW.bill_id USING ERRCODE = 'check_violation';
  END IF;
  IF (SELECT sum(amount_paise) FROM supplier_payment_allocations WHERE bill_id = NEW.bill_id)
     > bill.payable_paise - coalesce((SELECT sum(payable_reduction_paise) FROM purchase_returns WHERE bill_id = NEW.bill_id), 0) THEN
    RAISE EXCEPTION 'bill % would be over-paid', NEW.bill_id USING ERRCODE = 'check_violation';
  END IF;
  IF (SELECT sum(amount_paise) FROM supplier_payment_allocations WHERE payment_id = NEW.payment_id) > pay.amount_paise THEN
    RAISE EXCEPTION 'payment % would be over-allocated', NEW.payment_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER "supplier_payment_allocations_guard" AFTER INSERT OR UPDATE ON "supplier_payment_allocations"
  FOR EACH ROW EXECUTE FUNCTION closetx_guard_allocation();
