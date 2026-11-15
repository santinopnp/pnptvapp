'use strict';

/**
 * Entitlement Reconcile Service
 *
 * Final line of defence for the entitlement activation pipeline. Runs every
 * 15 min and once per day:
 *
 *   auditAndRepair()  — scan v_payment_fulfillment_health for stuck rows,
 *                       retry fulfilment up to 3 times per row, and escalate
 *                       anything still broken to #ops-incidents with per-row
 *                       detail (plan, user, failure_reason).
 *
 *   dailyDigest()     — 09:00 UTC post to the payments channel with counts
 *                       of each health_bucket so ops sees trends.
 *
 * The primary reconcile loop (privyCheckoutReconcileService) already retries
 * fulfilment and resurrects late arrivals. This service exists to close the
 * remaining gap: fulfilment paths that fail silently (grant throws, user link
 * missing, plan has zero add_ons, etc.) and to surface the state visibly so a
 * regression like the 2026-11 silence never runs undetected again.
 */

const { query } = require('../config/postgres');
const logger    = require('../utils/logger');

const MAX_REPAIR_ATTEMPTS = 3;
// In-process attempt counter. Survives for the lifetime of the bot container;
// on restart we start fresh (deliberate — restart often clears transient DB
// locks and schema-drift problems that caused the failure).
const _attempts = new Map(); // payment_id -> int

function _bumpAttempt(id) {
  const n = (_attempts.get(id) || 0) + 1;
  _attempts.set(id, n);
  return n;
}

async function _repairStuckConfirmed(row) {
  const svc = require('./privyCheckoutService');
  const attempt = _bumpAttempt(row.id);
  try {
    const res = await svc.fulfillCheckoutPayment(row.id);
    if (res.fulfilled) {
      _attempts.delete(row.id);
      logger.info('[entitlementReconcile] repaired stuck_confirmed', { paymentId: row.id, attempt });
      return { ok: true };
    }
    return { ok: false, reason: res.reason || 'fulfillment_returned_false', attempt };
  } catch (err) {
    return { ok: false, reason: `throw: ${err.message}`, attempt };
  }
}

async function _repairMissingEntitlement(row) {
  // Row is status='confirmed', fulfilled_at SET, kind='plan', but no linked
  // user_entitlement. Most likely cause: _grantEntitlements threw AFTER the
  // fulfilled_at claim stuck (bug fixed 2026-11-15: failure now releases the
  // claim and persists failure_reason). For legacy rows and any new regression,
  // release the claim so the standard retry path picks the row up.
  await query(
    `UPDATE checkout_payments
        SET fulfilled_at = NULL
      WHERE id = $1 AND status = 'confirmed'`,
    [row.id]
  );
  logger.info('[entitlementReconcile] released fulfilled_at on confirmed_missing_ent row', { paymentId: row.id });
  return _repairStuckConfirmed(row);
}

/**
 * Scan health view, attempt repair, escalate anything that fails N attempts.
 * Returns summary counts.
 */
async function auditAndRepair() {
  const { rows } = await query(
    `SELECT id, status, kind, plan_id, pnptv_user_id, buyer_email, amount_usd,
            created_at, fulfilled_at, failure_reason,
            linked_ent_count, expected_add_ons, health_bucket
       FROM v_payment_fulfillment_health
      WHERE health_bucket IN ('stuck_confirmed', 'confirmed_missing_ent')
      ORDER BY created_at ASC
      LIMIT 50`
  );

  const summary = { scanned: rows.length, repaired: 0, failed: 0, escalated: 0 };
  const escalations = [];

  for (const row of rows) {
    let outcome;
    if (row.health_bucket === 'stuck_confirmed') {
      outcome = await _repairStuckConfirmed(row);
    } else {
      outcome = await _repairMissingEntitlement(row);
    }

    if (outcome.ok) {
      summary.repaired++;
      continue;
    }
    summary.failed++;
    if ((outcome.attempt || _attempts.get(row.id) || 0) >= MAX_REPAIR_ATTEMPTS) {
      summary.escalated++;
      escalations.push({
        paymentId: row.id,
        plan: row.plan_id,
        userId: row.pnptv_user_id,
        email: row.buyer_email,
        amount: row.amount_usd,
        bucket: row.health_bucket,
        reason: outcome.reason || row.failure_reason || 'unknown',
        attempt: outcome.attempt,
      });
    }
  }

  if (escalations.length > 0) {
    // Fire-and-forget: Slack path has its own error handling + token dead-switch.
    setImmediate(() => _notifyEscalations(escalations).catch(err =>
      logger.warn('[entitlementReconcile] slack escalation failed', { err: err.message })
    ));
  }

  if (summary.scanned > 0) {
    logger.info('[entitlementReconcile] audit pass', summary);
  }
  return summary;
}

async function _notifyEscalations(escalations) {
  const slackOps = require('./slackOpsService');
  if (!slackOps.notifyPaymentFailed) return;
  for (const e of escalations) {
    await slackOps.notifyPaymentFailed({
      orderId: `PNP-${e.paymentId}`,
      userId:  e.userId || e.email || 'orphan',
      amount:  e.amount,
      currency: 'USD',
      plan:    e.plan,
      provider: 'Fulfilment retry',
      reason: `Entitlement grant failed ${e.attempt}× (bucket: ${e.bucket}). Last error: ${e.reason}. Needs manual look — POST /api/admin/checkout-payments/${e.paymentId}/resolve or grant via admin UI.`,
    });
  }
}

/**
 * Daily 09:00 UTC digest of fulfillment health. Posts a single Block Kit
 * message to #ops-payments with bucket counts for the last 30 days.
 */
async function dailyDigest() {
  const { rows } = await query(
    `SELECT health_bucket, COUNT(*)::int AS cnt
       FROM v_payment_fulfillment_health
      GROUP BY health_bucket
      ORDER BY health_bucket`
  );
  const counts = Object.fromEntries(rows.map(r => [r.health_bucket, r.cnt]));

  // Only wake ops if something actionable exists. "ok" / "ok_non_plan" / "other" don't count.
  const stuck    = counts.stuck_confirmed       || 0;
  const missing  = counts.confirmed_missing_ent || 0;
  const review   = counts.needs_review_stale    || 0;
  const recheck  = counts.failed_recheckable    || 0;
  const actionable = stuck + missing + review;

  const slackOps = require('./slackOpsService');
  if (!slackOps.notifyPaymentFailed) return { scanned: rows.length, actionable };

  if (actionable === 0 && recheck === 0) {
    logger.info('[entitlementReconcile] daily digest — all green', counts);
    return { scanned: rows.length, actionable, quiet: true };
  }

  // Reuse notifyPaymentFailed as the transport (it posts to the payments
  // channel) — the semantic is "ops needs to look at fulfillment".
  await slackOps.notifyPaymentFailed({
    orderId: `digest-${new Date().toISOString().slice(0,10)}`,
    userId: 'n/a',
    amount: stuck + missing,
    currency: 'rows',
    plan: 'fulfilment health',
    provider: 'Entitlement watchdog',
    reason: [
      `stuck_confirmed=${stuck}`,
      `confirmed_missing_ent=${missing}`,
      `needs_review_stale=${review}`,
      `failed_recheckable=${recheck}`,
      '',
      'See pgweb → v_payment_fulfillment_health for per-row detail.',
    ].join('\n'),
  });
  logger.info('[entitlementReconcile] daily digest posted', counts);
  return { scanned: rows.length, actionable, counts };
}

module.exports = {
  auditAndRepair,
  dailyDigest,
  _repairStuckConfirmed,
  _repairMissingEntitlement,
};
