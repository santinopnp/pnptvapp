-- Migration 456: Team Hub direct messages
-- Separate from the main-app direct_messages table so team chats never leak
-- into pnptv.app DM inboxes. Access restricted to active team_members only.

CREATE TABLE team_dm_threads (
  id              BIGSERIAL PRIMARY KEY,
  user_a          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_message_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (user_a < user_b),
  UNIQUE (user_a, user_b)
);
CREATE INDEX ON team_dm_threads(user_a, last_message_at DESC);
CREATE INDEX ON team_dm_threads(user_b, last_message_at DESC);

CREATE TABLE team_dm_messages (
  id         BIGSERIAL PRIMARY KEY,
  thread_id  BIGINT NOT NULL REFERENCES team_dm_threads(id) ON DELETE CASCADE,
  sender_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  read_at    TIMESTAMPTZ
);
CREATE INDEX ON team_dm_messages(thread_id, created_at DESC);
CREATE INDEX ON team_dm_messages(sender_id);
