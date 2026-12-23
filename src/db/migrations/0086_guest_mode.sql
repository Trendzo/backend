-- Guest mode (retailer app try-before-signup): sessions, quota counters, application link, config.
CREATE TABLE IF NOT EXISTS guest_sessions (
  id text PRIMARY KEY,
  account_id text REFERENCES retailer_accounts(id) ON DELETE SET NULL,
  store_id text REFERENCES retailer_stores(id) ON DELETE SET NULL,
  secret_hash text NOT NULL,
  ip_hash text,
  application_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  claimed_store_id text,
  claimed_via text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS guest_sessions_last_seen_idx ON guest_sessions (last_seen_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS guest_sessions_application_idx ON guest_sessions (application_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS guest_quota_counters (
  scope text NOT NULL,
  day date NOT NULL,
  kind text NOT NULL,
  count integer NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, day, kind)
);
--> statement-breakpoint
ALTER TABLE retailer_applications ADD COLUMN IF NOT EXISTS guest_session_id text;
--> statement-breakpoint
INSERT INTO platform_config (key, value, description) VALUES
  ('guest_mode_enabled', 'true'::jsonb, 'Retailer app: let visitors build draft products before signing up'),
  ('guest_max_products', '5'::jsonb, 'Guest mode: draft products a guest may create'),
  ('guest_max_mockup_runs', '5'::jsonb, 'Guest mode: AI mockup runs per guest (lifetime)'),
  ('guest_max_chat_turns', '60'::jsonb, 'Guest mode: AI chatbot turns per guest (lifetime)'),
  ('guest_max_voice_notes', '20'::jsonb, 'Guest mode: voice notes per guest (lifetime)'),
  ('guest_max_uploads', '100'::jsonb, 'Guest mode: photo uploads per guest (lifetime)'),
  ('guest_mints_per_ip_per_day', '10'::jsonb, 'Guest mode: new guest workspaces one IP may start per day'),
  ('guest_daily_mockup_budget', '300'::jsonb, 'Guest mode: platform-wide AI mockup runs per day across all guests'),
  ('guest_daily_chat_turn_budget', '3000'::jsonb, 'Guest mode: platform-wide AI chat turns per day across all guests'),
  ('guest_retention_days', '30'::jsonb, 'Guest mode: days an unused guest workspace is kept before cleanup')
ON CONFLICT (key) DO NOTHING;
