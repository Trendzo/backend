-- Onboarding v2: a verification cycle can be sent back to the retailer for corrections.
-- Separate migration: a new enum value cannot be used in the transaction that adds it.
ALTER TYPE kyc_reverification_status ADD VALUE IF NOT EXISTS 'changes_requested';
