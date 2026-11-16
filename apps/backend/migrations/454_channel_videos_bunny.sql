-- ============================================================================
-- Migration 454 — channel_videos: Bunny Stream columns
-- ============================================================================
-- Adds Bunny Stream GUID and library ID to channel_videos so the unified
-- upload path (POST /api/webapp/videos/upload/*) can store Bunny-hosted
-- videos alongside legacy Directus/Mux rows without breaking existing data.
--
-- Design decisions:
--   • Both columns are nullable — existing rows keep NULL (Directus/Mux still
--     valid); only new Bunny-uploaded rows will have these populated.
--   • bunny_library_id is BIGINT — Bunny library IDs are numeric.
--   • The unique partial index on bunny_guid prevents double-inserts while
--     ignoring the many NULL rows (old non-Bunny videos).
--   • No backfill — existing rows are unaffected.
-- ============================================================================

BEGIN;

ALTER TABLE channel_videos
    ADD COLUMN IF NOT EXISTS bunny_guid        TEXT    NULL,
    ADD COLUMN IF NOT EXISTS bunny_library_id  BIGINT  NULL;

-- Prevent two channel_videos rows from pointing at the same Bunny video.
-- The WHERE clause makes it a partial index, so NULL rows don't count toward
-- the uniqueness constraint (standard SQL: NULL != NULL).
CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_videos_bunny_guid
    ON channel_videos (bunny_guid)
    WHERE bunny_guid IS NOT NULL;

COMMIT;
