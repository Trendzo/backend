-- 0103: enum values the gateway-truth work (Phase 4) needs. Own file on purpose: Postgres refuses to
-- USE a value added by ALTER TYPE ... ADD VALUE in the same transaction that added it, and the
-- migration runner wraps each file in one transaction. 0104 uses them.
--
--  * gateway_capture_orphan_reason: a capture whose amount/currency does not match what the gateway
--    order was minted for, and a capture for a gateway order we have no payment row for at all.
--  * refund_disbursement_status 'processing': a refund leg claimed by the outbox / accepted by the
--    gateway but not yet final. It is the state that makes a double send impossible.
--  * payment_recon_discrepancy_kind: currency differences and chargebacks, which reconciliation v2 reports.
ALTER TYPE "public"."gateway_capture_orphan_reason" ADD VALUE IF NOT EXISTS 'amount_mismatch';
ALTER TYPE "public"."gateway_capture_orphan_reason" ADD VALUE IF NOT EXISTS 'unknown_gateway_order';
ALTER TYPE "public"."refund_disbursement_status" ADD VALUE IF NOT EXISTS 'processing';
ALTER TYPE "public"."payment_recon_discrepancy_kind" ADD VALUE IF NOT EXISTS 'currency_mismatch';
ALTER TYPE "public"."payment_recon_discrepancy_kind" ADD VALUE IF NOT EXISTS 'chargeback';
