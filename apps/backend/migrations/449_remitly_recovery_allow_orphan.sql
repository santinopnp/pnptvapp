-- 449_remitly_recovery_allow_orphan.sql
-- Allow NULL pnptv_user_id in remitly_recovery_log so we can track Remitly
-- recovery emails sent to Meld on-ramp buyers who abandoned BEFORE Privy
-- verify provisioned a pnptv_user_id. These rows get email only (no DM
-- possible — there's no user to DM) and get stamped with pnptv_user_id when
-- the admin resolves the payment.

ALTER TABLE remitly_recovery_log ALTER COLUMN pnptv_user_id DROP NOT NULL;
