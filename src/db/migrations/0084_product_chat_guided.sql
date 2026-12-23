-- Guided product chat: skipped/confirmed steps, reply language and photo hints live on the session.
ALTER TABLE product_chat_sessions ADD COLUMN IF NOT EXISTS guide_state jsonb NOT NULL DEFAULT '{}'::jsonb;
