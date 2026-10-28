-- Migration 441: add buyer_email to checkout_payments so unlinked payments can
-- be auto-claimed when a user later logs in with a matching email address.
ALTER TABLE checkout_payments
  ADD COLUMN IF NOT EXISTS buyer_email text;

CREATE INDEX IF NOT EXISTS idx_checkout_payments_buyer_email
  ON checkout_payments (lower(buyer_email))
  WHERE buyer_email IS NOT NULL AND pnptv_user_id IS NULL;
