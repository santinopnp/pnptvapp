-- 446: DM Access Passes + wipe of pre-gate DM history
--
-- Introduces a paid gate on direct messaging:
--   tier 'santino'  → unlimited DMs with @SantinoFurioso only (30d, $20)
--   tier 'everyone' → DM anyone, 500-message quota (30d, $150), top-up 6 Ru$h/msg over quota
--
-- Owner directive 2026-11-04: wipe all pre-gate DM history. One-shot, irreversible.

BEGIN;

CREATE TABLE IF NOT EXISTS dm_passes (
  id BIGSERIAL PRIMARY KEY,
  user_id VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tier VARCHAR(16) NOT NULL CHECK (tier IN ('santino', 'everyone')),
  expires_at TIMESTAMPTZ NOT NULL,
  quota_remaining INTEGER DEFAULT NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  source_payment_id BIGINT DEFAULT NULL,
  metadata JSONB DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_dm_passes_user_active
  ON dm_passes (user_id, expires_at DESC);

CREATE INDEX IF NOT EXISTS idx_dm_passes_active_lookup
  ON dm_passes (user_id, tier)
  WHERE expires_at > NOW();

TRUNCATE direct_messages, dm_threads, dm_thread_state, dm_mentions, dm_reactions
  RESTART IDENTITY CASCADE;

COMMIT;
