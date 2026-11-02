-- Migration 443: generalize checkout_payments for every Privy on-ramp purchase.
--
-- Token packages and call packages used to be credited immediately on the
-- client's "deposit submitted" signal, with no proof that money arrived. They
-- now go through the same pending → on-chain reconciliation → fulfil path as
-- plans, so checkout_payments needs to know WHAT was bought (kind) and the
-- fulfilment arguments (metadata).
--
-- Status values used by the application:
--   pending            — card accepted by the on-ramp, USDC not yet seen on-chain
--   confirmed          — matched to a real on-chain inflow (or verified tx)
--   failed_unconfirmed — no inflow within the timeout window
--   needs_review       — inflow could not be attributed unambiguously; an admin
--                        resolves it via /api/admin/checkout-payments/:id/resolve
--   rejected           — admin decided the row is not a real payment
--   legacy_unverified  — historical rows from before reconciliation existed

ALTER TABLE checkout_payments
  ADD COLUMN IF NOT EXISTS kind        text  NOT NULL DEFAULT 'plan',
  ADD COLUMN IF NOT EXISTS metadata    jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS fulfilled_at timestamptz;

-- Rows confirmed before this migration were fulfilled at confirmation time.
UPDATE checkout_payments
   SET fulfilled_at = created_at
 WHERE status = 'confirmed' AND fulfilled_at IS NULL AND pnptv_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_checkout_payments_open
  ON checkout_payments (status, created_at)
  WHERE status IN ('pending', 'needs_review');
