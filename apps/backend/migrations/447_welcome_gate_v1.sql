-- Welcome Gate v1 (2026-11-05). A one-time blocking modal on first load
-- that forces every user to watch/read Santino's platform-rules post.
-- Column is NULL until the user acknowledges; NOW() once they click accept.
ALTER TABLE users ADD COLUMN IF NOT EXISTS welcome_v1_ack_at TIMESTAMPTZ;
