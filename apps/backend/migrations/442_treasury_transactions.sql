-- Migration 442: immutable audit log for every outbound treasury transaction.
-- Insert-only — no UPDATE/DELETE allowed by application code.
CREATE TABLE IF NOT EXISTS treasury_transactions (
  id           bigserial    PRIMARY KEY,
  type         text         NOT NULL,  -- 'split_leg' | 'transfer' | 'earn_deposit'
  to_address   text,
  amount_usd   numeric(12,6),
  tx_hash      text,
  reference    text,
  triggered_by text,                   -- 'auto_split' | 'admin_sweep' | 'creator_payout' | etc.
  caller_ip    text,
  status       text         NOT NULL DEFAULT 'sent',   -- 'sent' | 'blocked' | 'failed'
  block_reason text,
  created_at   timestamptz  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_treasury_tx_created ON treasury_transactions (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_treasury_tx_status  ON treasury_transactions (status) WHERE status != 'sent';
