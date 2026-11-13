-- Welcome50 offer v1 (2026-11-13). New users get Lifetime PRIME at $50 for a
-- 2-hour window starting 1 hour after signup. Columns track per-user state;
-- eligibility is calculated live from users.created_at + these flags.
ALTER TABLE users ADD COLUMN IF NOT EXISTS welcome50_shown_at     TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS welcome50_purchased_at TIMESTAMPTZ;

-- Partial index to scan only not-yet-notified users during the T+1h cron tick.
CREATE INDEX IF NOT EXISTS idx_users_welcome50_eligible
  ON users (created_at)
  WHERE welcome50_shown_at IS NULL;

-- The lifetime50 SKU already exists in the plans table from the earlier flash.
-- It stays active so the price lookup works; access is gated server-side in
-- privyCheckoutService.verifyCheckoutPayment (only users inside the welcome
-- window can actually complete checkout for this plan).
UPDATE plans SET active = true, updated_at = NOW() WHERE id = 'lifetime50';
