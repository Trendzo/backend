-- Guest mode: placeholder statuses for the hidden guest account + store.
-- Separate migration: a new enum value cannot be used in the transaction that adds it.
ALTER TYPE retailer_account_status ADD VALUE IF NOT EXISTS 'guest';
--> statement-breakpoint
ALTER TYPE retailer_store_status ADD VALUE IF NOT EXISTS 'guest';
