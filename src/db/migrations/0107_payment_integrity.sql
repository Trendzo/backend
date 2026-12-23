-- 0107: money integrity the application used to be trusted to keep.
--
--  * A gateway reference identifies ONE payment row. Refund matching, reconciliation and the webhook
--    all look a payment up by it; two rows sharing one made every such lookup ambiguous. The only
--    duplicates in existence are the fabricated `TEST-<idempotency key>` references the removed
--    simulation wrote on test orders — they never named a real gateway payment — so they are made
--    distinct by suffixing the payment id, and the constraint then holds from here on.
--  * A refund or a refund leg of zero or less rupees is meaningless and used to be representable.
--  * The stalled-leg sweep that read refund_disbursements_pending_sweep_idx is gone (the outbox is the
--    only refund executor), so its index goes with it.
UPDATE "payments" p
SET "gateway_ref" = p."gateway_ref" || '~' || p."id"
WHERE p."gateway_ref" LIKE 'TEST-%'
  AND p."gateway_ref" IN (SELECT "gateway_ref" FROM "payments" WHERE "gateway_ref" IS NOT NULL GROUP BY "gateway_ref" HAVING COUNT(*) > 1);

CREATE UNIQUE INDEX "payments_gateway_ref_uniq" ON "payments" ("gateway_ref") WHERE "gateway_ref" IS NOT NULL;

ALTER TABLE "refunds" ADD CONSTRAINT "refunds_amount_positive" CHECK ("total_refund_paise" > 0);
ALTER TABLE "refund_disbursements" ADD CONSTRAINT "refund_disbursements_amount_positive" CHECK ("amount_paise" > 0);

DROP INDEX IF EXISTS "refund_disbursements_pending_sweep_idx";
