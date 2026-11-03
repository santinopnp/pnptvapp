-- daily_snapshot.sql
-- Computes all trackable leadership metrics and upserts into metrics_snapshots.
-- Safe to run multiple times on the same day (ON CONFLICT DO UPDATE).
-- Run daily at 03:00 UTC after activity settles.

DO $$
DECLARE
  snap_date  DATE := CURRENT_DATE;

  -- Growth
  v_dau              NUMERIC;
  v_mau              NUMERIC;
  v_dau_mau          NUMERIC;
  v_new_regs         NUMERIC;
  v_new_creators     NUMERIC;

  -- Revenue (rolling 30d)
  v_gross_rev        NUMERIC;
  v_paying_users     NUMERIC;
  v_arppu            NUMERIC;
  v_paying_conv      NUMERIC;
  v_creator_rev      NUMERIC;

  -- Community (rolling 30d)
  v_videos_uploaded  NUMERIC;
  v_messages_sent    NUMERIC;
  v_new_follows      NUMERIC;
  v_retention_30d    NUMERIC;

  -- Community extra
  v_mainstage_sessions NUMERIC;

  -- Trust & Safety (rolling 30d)
  v_reports_30d      NUMERIC;
  v_mod_sla_pct      NUMERIC;

BEGIN

  -- ── Growth ──────────────────────────────────────────────────────────────────

  SELECT
    COUNT(*) FILTER (WHERE last_login_at >= NOW() - INTERVAL '1 day'),
    COUNT(*) FILTER (WHERE last_login_at >= NOW() - INTERVAL '30 days')
  INTO v_dau, v_mau
  FROM users
  WHERE is_deleted = false;

  v_dau_mau := CASE WHEN v_mau > 0 THEN ROUND((v_dau / v_mau) * 100, 2) ELSE 0 END;

  SELECT COUNT(*) INTO v_new_regs
  FROM users
  WHERE created_at >= NOW() - INTERVAL '1 day' AND is_deleted = false;

  SELECT COUNT(*) INTO v_new_creators
  FROM users
  WHERE creator_status = 'active'
    AND updated_at >= NOW() - INTERVAL '1 day'
    AND is_deleted = false;

  -- ── Revenue ─────────────────────────────────────────────────────────────────

  SELECT
    COALESCE(SUM(amount::numeric), 0),
    COUNT(DISTINCT user_id)
  INTO v_gross_rev, v_paying_users
  FROM payments
  WHERE status = 'completed'
    AND completed_at >= NOW() - INTERVAL '30 days';

  v_arppu       := CASE WHEN v_paying_users > 0 THEN ROUND(v_gross_rev / v_paying_users, 2) ELSE 0 END;
  v_paying_conv := CASE WHEN v_mau > 0 THEN ROUND((v_paying_users / v_mau) * 100, 4) ELSE 0 END;

  -- Creator revenue = private call payments + creator subscriptions in last 30d
  SELECT COALESCE(SUM(bp.amount_cents::numeric / 100), 0) INTO v_creator_rev
  FROM booking_payments bp
  WHERE bp.status = 'completed'
    AND bp.paid_at >= NOW() - INTERVAL '30 days';

  SELECT v_creator_rev + COALESCE(
    (SELECT SUM(cs.price_usd::numeric)
     FROM creator_subscriptions cs
     WHERE cs.status = 'active'
       AND cs.started_at >= NOW() - INTERVAL '30 days'), 0
  ) INTO v_creator_rev;

  -- ── Community ───────────────────────────────────────────────────────────────

  SELECT COUNT(*) INTO v_videos_uploaded
  FROM social_posts
  WHERE media_type = 'video'
    AND created_at >= NOW() - INTERVAL '30 days'
    AND is_deleted = false;

  SELECT COUNT(*) INTO v_messages_sent
  FROM direct_messages
  WHERE created_at >= NOW() - INTERVAL '30 days'
    AND is_deleted = false;

  SELECT COUNT(*) INTO v_new_follows
  FROM user_follows
  WHERE created_at >= NOW() - INTERVAL '30 days';

  -- Retention: users created > 30d ago who logged in during the last 30d
  SELECT CASE WHEN base.total > 0 THEN ROUND((returned.cnt::numeric / base.total) * 100, 2) ELSE 0 END
  INTO v_retention_30d
  FROM (
    SELECT COUNT(*) AS total FROM users
    WHERE created_at <= NOW() - INTERVAL '30 days' AND is_deleted = false
  ) base,
  (
    SELECT COUNT(*) AS cnt FROM users
    WHERE created_at <= NOW() - INTERVAL '30 days'
      AND last_login_at >= NOW() - INTERVAL '30 days'
      AND is_deleted = false
  ) returned;

  SELECT COUNT(*) INTO v_mainstage_sessions
  FROM main_stage_sessions
  WHERE joined_at >= NOW() - INTERVAL '30 days';

  -- ── Trust & Safety ──────────────────────────────────────────────────────────

  SELECT COUNT(*) INTO v_reports_30d
  FROM user_reports
  WHERE created_at >= NOW() - INTERVAL '30 days';

  -- SLA = reports reviewed within 24h / total reviewed reports in last 30d
  SELECT
    CASE WHEN COUNT(*) > 0
      THEN ROUND(
        COUNT(*) FILTER (
          WHERE reviewed_at IS NOT NULL
            AND reviewed_at - created_at <= INTERVAL '24 hours'
        )::numeric / COUNT(*) * 100, 2)
      ELSE NULL
    END
  INTO v_mod_sla_pct
  FROM user_reports
  WHERE created_at >= NOW() - INTERVAL '30 days'
    AND reviewed_at IS NOT NULL;

  -- ── Upsert all metrics ───────────────────────────────────────────────────────

  INSERT INTO metrics_snapshots (snapshot_date, metric, value) VALUES
    (snap_date, 'growth.dau',                  v_dau),
    (snap_date, 'growth.mau',                  v_mau),
    (snap_date, 'growth.dau_mau_pct',          v_dau_mau),
    (snap_date, 'growth.new_registrations',    v_new_regs),
    (snap_date, 'growth.new_creators',         v_new_creators),
    (snap_date, 'revenue.gross_30d',           v_gross_rev),
    (snap_date, 'revenue.paying_users_30d',    v_paying_users),
    (snap_date, 'revenue.arppu',               v_arppu),
    (snap_date, 'revenue.paying_conv_pct',     v_paying_conv),
    (snap_date, 'revenue.creator_rev_30d',     v_creator_rev),
    (snap_date, 'community.videos_30d',        v_videos_uploaded),
    (snap_date, 'community.messages_30d',      v_messages_sent),
    (snap_date, 'community.new_follows_30d',   v_new_follows),
    (snap_date, 'community.retention_30d_pct', v_retention_30d),
    (snap_date, 'community.mainstage_sessions_30d', v_mainstage_sessions),
    (snap_date, 'trust.reports_30d',           v_reports_30d),
    (snap_date, 'trust.mod_sla_pct',           v_mod_sla_pct)
  ON CONFLICT (snapshot_date, metric) DO UPDATE
    SET value = EXCLUDED.value, computed_at = now();

END $$;
