-- 0101: a COD delivery can legitimately collect less than was due (customer short of cash). The driver
-- cash ledger records the actual cash as 'collected' and the gap as a flagged 'shortfall' entry, which
-- never counts toward what the driver owes (it is cash that was never received).
--
-- Own file on purpose: Postgres refuses to USE a value added by ALTER TYPE ... ADD VALUE in the same
-- transaction that added it, and the migration runner wraps each file in one transaction. 0102 uses it.
ALTER TYPE "public"."driver_cash_entry_kind" ADD VALUE IF NOT EXISTS 'shortfall';
