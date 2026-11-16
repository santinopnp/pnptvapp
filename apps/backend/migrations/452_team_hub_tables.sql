-- Migration 452: Team Hub tables
-- team_members, team_group_threads, team_group_messages, team_approvals

-- team_members: maps existing users to volunteer roles (admin-assigned only)
CREATE TABLE team_members (
  id            BIGSERIAL PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role          TEXT NOT NULL CHECK (role IN ('creator','debugger','marketing','cs','social','community','admin')),
  assigned_by   TEXT REFERENCES users(id),
  assigned_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  is_active     BOOLEAN NOT NULL DEFAULT true,
  notes         TEXT,
  UNIQUE (user_id)  -- one role per user
);
CREATE INDEX ON team_members(role);
CREATE INDEX ON team_members(user_id);

-- team_group_threads: one per role slug (seeded below)
CREATE TABLE team_group_threads (
  id         BIGSERIAL PRIMARY KEY,
  role_slug  TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO team_group_threads (role_slug, name) VALUES
  ('creator',   '#creators'),
  ('debugger',  '#debuggers'),
  ('marketing', '#marketing'),
  ('cs',        '#customer-service'),
  ('social',    '#social-media'),
  ('community', '#community'),
  ('admin',     '#admin');

-- team_group_messages: messages posted to a role group channel
CREATE TABLE team_group_messages (
  id          BIGSERIAL PRIMARY KEY,
  thread_id   BIGINT NOT NULL REFERENCES team_group_threads(id) ON DELETE CASCADE,
  sender_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content     TEXT NOT NULL,
  media_url   TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  edited_at   TIMESTAMPTZ
);
CREATE INDEX ON team_group_messages(thread_id, created_at DESC);
CREATE INDEX ON team_group_messages(sender_id);

-- team_approvals: pending broadcast/social-post approvals before they go live
CREATE TABLE team_approvals (
  id            BIGSERIAL PRIMARY KEY,
  type          TEXT NOT NULL CHECK (type IN ('broadcast','x_post','tg_preview','email_campaign')),
  payload       JSONB NOT NULL DEFAULT '{}',
  submitted_by  TEXT NOT NULL REFERENCES users(id),
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  reviewed_by   TEXT REFERENCES users(id),
  reviewed_at   TIMESTAMPTZ,
  review_note   TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX ON team_approvals(status, created_at DESC);
CREATE INDEX ON team_approvals(submitted_by);
