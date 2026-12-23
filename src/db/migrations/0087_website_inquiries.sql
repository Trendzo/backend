-- Public website (trendzonow.com) Contact + Store-partner submissions, viewed in the admin portal.
CREATE TABLE IF NOT EXISTS website_inquiries (
  id text PRIMARY KEY,
  kind text NOT NULL,
  name text NOT NULL,
  email text NOT NULL,
  phone text,
  topic text,
  message text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'new',
  admin_note text,
  handled_by_admin_id text,
  ip_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS website_inquiries_status_created_idx ON website_inquiries (status, created_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS website_inquiries_ip_created_idx ON website_inquiries (ip_hash, created_at);
