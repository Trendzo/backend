-- 0121: a driver who paid more out of pocket than he collected (refunds handed to customers at reverse pickups) is
-- owed money by the platform; the cash he is repaid is recorded as a 'reimbursement' entry so the negative balance
-- can be cleared. Added to the 'collected' side of the sum: it brings his balance back toward zero.
--
-- Own file on purpose: Postgres refuses to USE a value added by ALTER TYPE ... ADD VALUE in the same transaction
-- that added it, and the migration runner wraps each file in one transaction.
ALTER TYPE "public"."driver_cash_entry_kind" ADD VALUE IF NOT EXISTS 'reimbursement';
