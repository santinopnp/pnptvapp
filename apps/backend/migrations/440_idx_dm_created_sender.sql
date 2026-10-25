-- Migration 440: index to speed up DM spam-detection query
-- Query scans direct_messages for the last hour grouped by sender.
-- Old index (sender_id, recipient_id, created_at) forced a full-table scan;
-- new index puts created_at first so only recent rows are visited.
-- Applied to prod CONCURRENTLY on 2026-10-25; ~960ms → ~2ms.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_dm_created_sender
  ON direct_messages (created_at DESC, sender_id);
