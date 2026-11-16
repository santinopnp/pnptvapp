-- Add google_id column (may already exist in prod; IF NOT EXISTS is safe)
ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id VARCHAR(255);

-- Partial unique index: only enforces uniqueness for non-null google_ids
CREATE UNIQUE INDEX IF NOT EXISTS users_google_id_uidx
  ON users (google_id)
  WHERE google_id IS NOT NULL;

-- Index for fast lookup by google_id
CREATE INDEX IF NOT EXISTS idx_users_google_id
  ON users (google_id)
  WHERE google_id IS NOT NULL;
