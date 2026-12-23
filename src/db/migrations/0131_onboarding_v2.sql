-- Onboarding v2: signup is phone OTP + store name and yields a real account + store at once;
-- verification (KYC) happens later, in-app, on the kyc_reverifications cycle tables.
--   * retailer_stores: verified_at is the single "may sell" switch; verification data nullable
--   * retailer_accounts: identity is the phone; email/password optional; one owner per store
--   * kyc_reverifications: kind (initial|renewal), details, field_reviews, nullable deadlines
--   * retailer_device_sessions + allowance_counters replace guest_sessions + guest_quota_counters
--   * the pre-approval application tables and their enums are dropped

CREATE TYPE kyc_cycle_kind AS ENUM ('initial', 'renewal');
--> statement-breakpoint

-- ---------------------------------------------------------------- stores
ALTER TABLE retailer_stores ADD COLUMN registered_name text;
--> statement-breakpoint
ALTER TABLE retailer_stores ADD COLUMN pincode text;
--> statement-breakpoint
ALTER TABLE retailer_stores ADD COLUMN verified_at timestamptz;
--> statement-breakpoint
ALTER TABLE retailer_stores ALTER COLUMN gstin DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE retailer_stores ALTER COLUMN address DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE retailer_stores ALTER COLUMN state_code DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE retailer_stores ALTER COLUMN lat DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE retailer_stores ALTER COLUMN lng DROP NOT NULL;
--> statement-breakpoint

-- ------------------------------------------------------------- accounts
ALTER TABLE retailer_accounts ALTER COLUMN email DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE retailer_accounts ALTER COLUMN password_hash DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE retailer_accounts ALTER COLUMN legal_name DROP NOT NULL;
--> statement-breakpoint

-- ------------------------------------------- data: who is already verified
-- Until now a (non-guest) store only existed after an admin approved it or created it, so
-- every existing real store counts as verified. Guest stores are recognised by status here,
-- before the store-level 'guest' value goes away.
UPDATE retailer_stores
   SET verified_at = created_at, registered_name = legal_name
 WHERE status::text <> 'guest';
--> statement-breakpoint
-- Guest workspaces held placeholder identity values ('' / 0); now that the columns are nullable, say "unknown".
UPDATE retailer_stores SET gstin = NULL, address = NULL, state_code = NULL, lat = NULL, lng = NULL
 WHERE status::text = 'guest';
--> statement-breakpoint
UPDATE retailer_stores SET status = 'onboarding' WHERE status::text = 'guest';
--> statement-breakpoint
-- Legacy email signups that never got a store: give them one (unverified), so every real
-- account owns a store. The id is derived from the account id so it can be linked back.
INSERT INTO retailer_stores (id, legal_entity_id, legal_name, gstin, platform_fee_bp, status, created_at)
SELECT 'str_' || md5(a.id), a.id, COALESCE(NULLIF(a.legal_name, ''), 'My store'), NULLIF(a.gstin, ''), 1000, 'onboarding', a.created_at
  FROM retailer_accounts a
 WHERE a.status::text = 'pending_approval' AND a.store_id IS NULL;
--> statement-breakpoint
UPDATE retailer_accounts SET store_id = 'str_' || md5(id)
 WHERE status::text = 'pending_approval' AND store_id IS NULL;
--> statement-breakpoint

-- --------------------------------------------------------- status enums
ALTER TABLE retailer_accounts ALTER COLUMN status DROP DEFAULT;
--> statement-breakpoint
ALTER TYPE retailer_account_status RENAME TO retailer_account_status_old;
--> statement-breakpoint
CREATE TYPE retailer_account_status AS ENUM ('active', 'terminated', 'closed', 'guest');
--> statement-breakpoint
ALTER TABLE retailer_accounts ALTER COLUMN status TYPE retailer_account_status
  USING (CASE WHEN status::text = 'pending_approval' THEN 'active' ELSE status::text END)::retailer_account_status;
--> statement-breakpoint
ALTER TABLE retailer_accounts ALTER COLUMN status SET DEFAULT 'active';
--> statement-breakpoint
DROP TYPE retailer_account_status_old;
--> statement-breakpoint
ALTER TABLE retailer_stores ALTER COLUMN status DROP DEFAULT;
--> statement-breakpoint
-- The pause guard compares status to the enum, so it must be dropped while the type is swapped.
ALTER TABLE retailer_stores DROP CONSTRAINT retailer_stores_pause_guard;
--> statement-breakpoint
ALTER TYPE retailer_store_status RENAME TO retailer_store_status_old;
--> statement-breakpoint
CREATE TYPE retailer_store_status AS ENUM ('onboarding', 'active', 'paused', 'suspended', 'terminated');
--> statement-breakpoint
ALTER TABLE retailer_stores ALTER COLUMN status TYPE retailer_store_status
  USING status::text::retailer_store_status;
--> statement-breakpoint
ALTER TABLE retailer_stores ALTER COLUMN status SET DEFAULT 'onboarding';
--> statement-breakpoint
ALTER TABLE retailer_stores ADD CONSTRAINT "retailer_stores_pause_guard" CHECK ("retailer_stores"."status" = 'paused' OR ("retailer_stores"."pause_visibility" IS NULL AND "retailer_stores"."pause_reason" IS NULL AND "retailer_stores"."pause_until" IS NULL));
--> statement-breakpoint
DROP TYPE retailer_store_status_old;
--> statement-breakpoint

-- ----------------------------------------------------------- one owner
UPDATE retailer_accounts a SET sub_role = 'manager'
  FROM (
    SELECT id, row_number() OVER (PARTITION BY store_id ORDER BY created_at, id) AS rn
      FROM retailer_accounts
     WHERE sub_role = 'owner' AND store_id IS NOT NULL
  ) d
 WHERE a.id = d.id AND d.rn > 1;
--> statement-breakpoint
CREATE UNIQUE INDEX retailer_accounts_one_owner_idx ON retailer_accounts (store_id) WHERE sub_role = 'owner';
--> statement-breakpoint
ALTER TABLE retailer_accounts DROP COLUMN gstin;
--> statement-breakpoint

-- ------------------------------------------------------ verification cycle
ALTER TABLE kyc_reverifications ADD COLUMN kind kyc_cycle_kind NOT NULL DEFAULT 'renewal';
--> statement-breakpoint
ALTER TABLE kyc_reverifications ADD COLUMN details jsonb NOT NULL DEFAULT '{}'::jsonb;
--> statement-breakpoint
ALTER TABLE kyc_reverifications ADD COLUMN field_reviews jsonb NOT NULL DEFAULT '{}'::jsonb;
--> statement-breakpoint
ALTER TABLE kyc_reverifications ADD COLUMN retailer_note text;
--> statement-breakpoint
ALTER TABLE kyc_reverifications ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
--> statement-breakpoint
ALTER TABLE kyc_reverifications ALTER COLUMN due_at DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE kyc_reverifications ALTER COLUMN grace_period_ends_at DROP NOT NULL;
--> statement-breakpoint
CREATE INDEX kyc_reverifications_store_idx ON kyc_reverifications (store_id, kind);
--> statement-breakpoint
-- A renewal that was sent back used to be called 'rejected'; it is a working state (the retailer fixes
-- and resubmits), now 'changes_requested'. 'rejected' is terminal and only for initial verifications.
UPDATE kyc_reverifications SET status = 'changes_requested' WHERE status = 'rejected';
--> statement-breakpoint

-- ------------------------------------------- device sessions + allowances
CREATE TABLE retailer_device_sessions (
  id text PRIMARY KEY,
  account_id text REFERENCES retailer_accounts(id) ON DELETE SET NULL,
  secret_hash text NOT NULL,
  ip_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_reason text
);
--> statement-breakpoint
CREATE INDEX retailer_device_sessions_account_idx ON retailer_device_sessions (account_id);
--> statement-breakpoint
CREATE INDEX retailer_device_sessions_last_seen_idx ON retailer_device_sessions (last_seen_at);
--> statement-breakpoint
CREATE TABLE allowance_counters (
  scope text NOT NULL,
  day date NOT NULL,
  kind text NOT NULL,
  count integer NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, day, kind)
);
--> statement-breakpoint
INSERT INTO retailer_device_sessions (id, account_id, secret_hash, ip_hash, created_at, last_seen_at, revoked_at, revoked_reason)
SELECT id, account_id, secret_hash, ip_hash, created_at, last_seen_at, claimed_at,
       CASE WHEN claimed_at IS NOT NULL THEN 'claimed' END
  FROM guest_sessions;
--> statement-breakpoint
INSERT INTO allowance_counters (scope, day, kind, count)
SELECT 'store:' || gs.store_id, q.day, q.kind, q.count
  FROM guest_quota_counters q
  JOIN guest_sessions gs ON q.scope = 'g:' || gs.id
 WHERE gs.store_id IS NOT NULL
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO allowance_counters (scope, day, kind, count)
SELECT scope, day, kind, count FROM guest_quota_counters WHERE scope NOT LIKE 'g:%'
ON CONFLICT DO NOTHING;
--> statement-breakpoint
DROP TABLE guest_quota_counters;
--> statement-breakpoint
DROP TABLE guest_sessions;
--> statement-breakpoint

-- ------------------------------------------ pre-approval applications gone
DROP TABLE IF EXISTS application_messages;
--> statement-breakpoint
DROP TABLE IF EXISTS application_verification_checks;
--> statement-breakpoint
DROP TABLE IF EXISTS application_documents;
--> statement-breakpoint
DROP TABLE IF EXISTS retailer_applications;
--> statement-breakpoint
DROP TYPE IF EXISTS application_status;
--> statement-breakpoint
DROP TYPE IF EXISTS application_document_kind;
--> statement-breakpoint
DROP TYPE IF EXISTS verification_check_kind;
--> statement-breakpoint
DROP TYPE IF EXISTS verification_check_status;
--> statement-breakpoint

-- ------------------------------------------------------------- settings
-- Guest-only AI budgets now cover every unverified store, so the keys are renamed.
UPDATE platform_config SET key = 'pre_verification_daily_mockup_budget'
 WHERE key = 'guest_daily_mockup_budget'
   AND NOT EXISTS (SELECT 1 FROM platform_config WHERE key = 'pre_verification_daily_mockup_budget');
--> statement-breakpoint
UPDATE platform_config SET key = 'pre_verification_daily_chat_turn_budget'
 WHERE key = 'guest_daily_chat_turn_budget'
   AND NOT EXISTS (SELECT 1 FROM platform_config WHERE key = 'pre_verification_daily_chat_turn_budget');
