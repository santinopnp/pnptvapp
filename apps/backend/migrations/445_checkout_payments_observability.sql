-- 445_checkout_payments_observability.sql
-- Surface split and failure outcomes on checkout_payments so operators can
-- query them in SQL instead of grepping Slack / logs.

ALTER TABLE checkout_payments
  ADD COLUMN IF NOT EXISTS split_status   TEXT,
  ADD COLUMN IF NOT EXISTS split_details  JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS failure_reason TEXT;

COMMENT ON COLUMN checkout_payments.split_status IS
  '35/35/20/10 on-chain split outcome: NULL=not attempted; succeeded_all | partial | failed_all | skipped_killed | insufficient_balance';
COMMENT ON COLUMN checkout_payments.split_details IS
  'Per-leg split outcome blob, e.g. {"moises":{"hash":"0x..","ok":true},"treasury":{...},"reinversion":{...},"carlosBalanceUsd":123.45,"requiredUsd":99.99}';
COMMENT ON COLUMN checkout_payments.failure_reason IS
  'Set when a payment ends in failed_unconfirmed or needs_review. Human-readable.';

CREATE INDEX IF NOT EXISTS idx_checkout_payments_split_status
  ON checkout_payments (split_status)
  WHERE split_status IS NOT NULL AND split_status <> 'succeeded_all';
