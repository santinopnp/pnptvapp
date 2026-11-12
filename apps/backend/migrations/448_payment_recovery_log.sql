-- 448_payment_recovery_log.sql
-- Audit trail for Remitly-based payment recovery DMs & manual activations.
--
-- When a checkout_payments row stays pending past the recovery threshold
-- (30 min), paymentRecoveryDmService sends a DM + email offering Remitly
-- as an alternative payment method (Colombia · Breve · acct 3028573797,
-- Carlos Jimenez). The log captures every such send so we can later
-- reconcile Remitly-activated payments against the 35/35/20/10 split
-- that the normal checkout flow would have performed.
--
-- NB: table name is remitly_recovery_log, not payment_recovery_log —
-- the latter is already used by the n8n legacy-payments automation.
--
-- activated_at / activated_by are stamped by the admin "resolve" endpoint
-- once the user DMs Santino with their Remitly proof and he activates.

CREATE TABLE IF NOT EXISTS remitly_recovery_log (
  id                   BIGSERIAL PRIMARY KEY,
  checkout_payment_id  BIGINT NOT NULL REFERENCES checkout_payments(id) ON DELETE CASCADE,
  pnptv_user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  buyer_email          TEXT,
  amount_usd           NUMERIC(12,6) NOT NULL,
  plan_id              TEXT,
  dm_sent_at           TIMESTAMPTZ,
  email_sent_at        TIMESTAMPTZ,
  activated_at         TIMESTAMPTZ,
  activated_by         TEXT REFERENCES users(id) ON DELETE SET NULL,
  activation_notes     TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rrl_payment     ON remitly_recovery_log(checkout_payment_id);
CREATE INDEX IF NOT EXISTS idx_rrl_user        ON remitly_recovery_log(pnptv_user_id);
CREATE INDEX IF NOT EXISTS idx_rrl_pending_act ON remitly_recovery_log(created_at DESC) WHERE activated_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_rrl_payment_unique ON remitly_recovery_log(checkout_payment_id);
