-- 451_payment_fulfillment_health_view.sql
-- Observability view for the entitlement activation watchdog.
--
-- Rolls up `checkout_payments` into the four states ops actually cares about:
--   • stuck_confirmed           → status='confirmed' but fulfilled_at IS NULL (retry path should pick up)
--   • confirmed_missing_ent     → status='confirmed', fulfilled_at SET, kind='plan', but no linked user_entitlement
--   • needs_review_stale        → status='needs_review' older than 24h
--   • failed_recheckable        → status='failed_unconfirmed' within last 7d with a pnptv_user_id
--
-- Exposed via pgweb at a glance; also what the daily 09:00 UTC Slack digest reads.

CREATE OR REPLACE VIEW v_payment_fulfillment_health AS
WITH per_payment AS (
  SELECT
    cp.id,
    cp.status,
    cp.kind,
    cp.plan_id,
    cp.pnptv_user_id,
    cp.buyer_email,
    cp.amount_usd,
    cp.created_at,
    cp.fulfilled_at,
    cp.failure_reason,
    (SELECT COUNT(*) FROM user_entitlements e
       WHERE e.source_payment_id = 'checkout_payment:' || cp.id::text) AS linked_ent_count,
    (SELECT COUNT(*) FROM plan_add_ons pa WHERE pa.plan_id = cp.plan_id) AS expected_add_ons,
    -- True when the buyer currently holds an active entitlement for AT LEAST ONE
    -- of the add-ons this plan is supposed to grant. Covers the common case
    -- where a later payment's ON CONFLICT DO UPDATE swallowed the source_payment_id
    -- link while legitimately extending the user's coverage. Also covers lifetime
    -- holders whose new purchase correctly skipped the grant.
    EXISTS (
      SELECT 1 FROM plan_add_ons pa
        JOIN user_entitlements e
          ON e.user_id = cp.pnptv_user_id
         AND e.add_on_id = pa.add_on_id
         AND e.is_consumed = false
         AND (e.is_lifetime = true OR e.expires_at > NOW())
       WHERE pa.plan_id = cp.plan_id
    ) AS user_has_coverage
  FROM checkout_payments cp
  WHERE cp.created_at > NOW() - INTERVAL '30 days'
)
SELECT
  id,
  status,
  kind,
  plan_id,
  pnptv_user_id,
  buyer_email,
  amount_usd,
  created_at,
  fulfilled_at,
  failure_reason,
  linked_ent_count,
  expected_add_ons,
  CASE
    -- Orphan: on-chain USDC landed, buyer email is known, but no PNPtv
    -- account exists at that email yet. Handled by privyCheckoutOrphanService
    -- (sends claim email) and by the register/login/email-change claim flow.
    -- Not actionable from the watchdog — bucketed separately so alerts stay quiet.
    WHEN status = 'confirmed' AND pnptv_user_id IS NULL
      THEN 'orphan_unclaimed'
    WHEN status = 'confirmed' AND fulfilled_at IS NULL
      THEN 'stuck_confirmed'
    -- Real bug: user paid, grant should have happened, but user holds no
    -- active entitlement for ANY of this plan's add-ons. Not just "payment
    -- has no linked row" — that's noisy (ON CONFLICT swallows + lifetime skips).
    WHEN status = 'confirmed' AND kind = 'plan' AND expected_add_ons > 0
         AND linked_ent_count = 0 AND NOT user_has_coverage
      THEN 'confirmed_missing_ent'
    WHEN status = 'needs_review' AND created_at < NOW() - INTERVAL '24 hours'
      THEN 'needs_review_stale'
    WHEN status = 'failed_unconfirmed'
         AND created_at > NOW() - INTERVAL '7 days'
         AND pnptv_user_id IS NOT NULL
      THEN 'failed_recheckable'
    WHEN status = 'confirmed' AND (linked_ent_count > 0 OR user_has_coverage)
      THEN 'ok'
    WHEN status = 'confirmed' AND kind <> 'plan'
      THEN 'ok_non_plan'
    ELSE 'other'
  END AS health_bucket
FROM per_payment;

COMMENT ON VIEW v_payment_fulfillment_health IS
  'Rollup of checkout_payments into actionable health buckets. Read by entitlementReconcileService.auditAndRepair() and the 09:00 UTC Slack digest.';
