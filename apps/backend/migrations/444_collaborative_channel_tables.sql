-- Migration 444: Collaborative channel revenue split tables (2026-11-03).
--
-- Introduces two tables:
--
--  channel_revenue_splits  — custom per-channel split config (carlos/platform/pool).
--                            One row per channel; UNIQUE(channel_id). Used by
--                            collaborativeChannelService to override the default 70/30
--                            split when a subscription payment is recorded.
--
--  channel_contributors    — contributors who have consented to pool their videos into
--                            a collaborative channel. Tracks per-creator video_count so
--                            the equal-split qualifier can be checked without a live COUNT.
--
-- All statements are idempotent (IF NOT EXISTS / CREATE UNIQUE INDEX IF NOT EXISTS).

-- ── channel_revenue_splits ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS channel_revenue_splits (
  id                     serial                    PRIMARY KEY,
  channel_id             integer                   NOT NULL REFERENCES creator_channels(id) ON DELETE CASCADE,
  carlos_pct             numeric(5,2)              NOT NULL DEFAULT 20,
  platform_pct           numeric(5,2)              NOT NULL DEFAULT 10,
  contributor_pool_pct   numeric(5,2)              NOT NULL DEFAULT 70,
  min_videos_to_qualify  integer                   NOT NULL DEFAULT 2,
  split_method           text                      NOT NULL DEFAULT 'equal',
  created_at             timestamptz               NOT NULL DEFAULT NOW(),
  UNIQUE(channel_id),
  CONSTRAINT chk_split_pct_sum CHECK (
    carlos_pct + platform_pct + contributor_pool_pct = 100
  ),
  CONSTRAINT chk_split_method CHECK (split_method IN ('equal', 'proportional'))
);

CREATE INDEX IF NOT EXISTS idx_channel_revenue_splits_channel
  ON channel_revenue_splits (channel_id);

-- ── channel_contributors ──────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS channel_contributors (
  id           serial                    PRIMARY KEY,
  channel_id   integer                   NOT NULL REFERENCES creator_channels(id) ON DELETE CASCADE,
  creator_id   varchar(255)              NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  consented_at timestamptz               NOT NULL DEFAULT NOW(),
  is_active    boolean                   NOT NULL DEFAULT true,
  video_count  integer                   NOT NULL DEFAULT 0,
  UNIQUE(channel_id, creator_id)
);

CREATE INDEX IF NOT EXISTS idx_channel_contributors_channel
  ON channel_contributors (channel_id) WHERE is_active = true;

CREATE INDEX IF NOT EXISTS idx_channel_contributors_creator
  ON channel_contributors (creator_id);
