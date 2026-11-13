'use strict';

/**
 * welcomeOfferService.js
 *
 * Welcome50 offer: new users get Lifetime PRIME at $50 for a 2-hour window
 * starting 1 hour after signup. Eligibility is computed live from
 * users.created_at + welcome50_shown_at + welcome50_purchased_at + the lack
 * of an existing lifetime PRIME entitlement.
 *
 * Kill switch: WELCOME50_ENABLED=true (default false)
 * Retro cutoff: WELCOME50_LAUNCH_AT=<ISO>  (users created before this are NEVER eligible)
 * Window:       1h → 3h after users.created_at
 */

const { query } = require('../config/postgres');
const logger    = require('../utils/logger');

const WINDOW_START_MS = 60  * 60 * 1000; // T+1h
const WINDOW_END_MS   = 180 * 60 * 1000; // T+3h
const OFFER_PLAN_ID   = 'lifetime50';
const OFFER_PRICE_USD = 50;

function isEnabled() {
  return String(process.env.WELCOME50_ENABLED || '').toLowerCase() === 'true';
}

function launchCutoffISO() {
  // Users created strictly before this timestamp never see the offer.
  // Defaults to 2026-11-13T09:00:00Z (the planned rollout moment).
  return process.env.WELCOME50_LAUNCH_AT || '2026-11-13T09:00:00Z';
}

/**
 * @param {string} userId  pnptv user id
 * @returns {Promise<{eligible:boolean, expires_at?:string, price?:number, offer_id?:string, reason?:string}>}
 */
async function checkEligibility(userId) {
  if (!isEnabled())    return { eligible: false, reason: 'disabled' };
  if (!userId)         return { eligible: false, reason: 'no_user' };

  const launchCutoff = launchCutoffISO();

  const { rows } = await query(
    `SELECT
       u.id,
       u.created_at,
       u.welcome50_purchased_at,
       u.role,
       COALESCE(u.is_active, true) AS is_active,
       EXISTS(
         SELECT 1 FROM user_entitlements ue
          WHERE ue.user_id = u.id
            AND ue.add_on_id = 'prime'
            AND ue.is_lifetime = true
            AND ue.is_consumed = false
       ) AS has_lifetime_prime
     FROM users u
     WHERE u.id = $1`,
    [userId]
  );

  const u = rows[0];
  if (!u)                         return { eligible: false, reason: 'user_not_found' };
  if (u.role === 'banned')        return { eligible: false, reason: 'banned' };
  if (!u.is_active)               return { eligible: false, reason: 'inactive' };
  if (u.welcome50_purchased_at)   return { eligible: false, reason: 'already_purchased' };
  if (u.has_lifetime_prime)       return { eligible: false, reason: 'already_lifetime' };

  const createdMs = new Date(u.created_at).getTime();
  if (createdMs < new Date(launchCutoff).getTime()) {
    return { eligible: false, reason: 'pre_launch_cohort' };
  }

  const nowMs    = Date.now();
  const openAtMs = createdMs + WINDOW_START_MS;
  const expMs    = createdMs + WINDOW_END_MS;

  if (nowMs < openAtMs) return { eligible: false, reason: 'too_early',    opens_at: new Date(openAtMs).toISOString() };
  if (nowMs > expMs)    return { eligible: false, reason: 'window_closed' };

  let plan = null;
  try {
    const PlanModel = require('../models/planModel');
    plan = await PlanModel.getById(OFFER_PLAN_ID);
  } catch (e) {
    logger.warn('[welcomeOffer] plan load failed', { err: e.message });
  }

  return {
    eligible:   true,
    expires_at: new Date(expMs).toISOString(),
    price:      OFFER_PRICE_USD,
    offer_id:   'welcome50',
    plan_id:    OFFER_PLAN_ID,
    plan,
  };
}

/**
 * Mark that the user has been notified (push/DM/banner impression). Idempotent.
 */
async function markShown(userId) {
  if (!userId) return;
  await query(
    `UPDATE users
        SET welcome50_shown_at = COALESCE(welcome50_shown_at, NOW())
      WHERE id = $1`,
    [userId]
  );
}

/**
 * Called from the checkout fulfilment path when a lifetime50 payment confirms.
 */
async function markPurchased(userId) {
  if (!userId) return;
  await query(
    `UPDATE users
        SET welcome50_purchased_at = COALESCE(welcome50_purchased_at, NOW())
      WHERE id = $1`,
    [userId]
  );
}

/**
 * Returns the pool of users to notify on this cron tick. We send exactly one
 * notification pass per user, when they cross T+1h for the first time.
 * Cron runs every 10 min so the pass fires within 10 min of eligibility.
 */
async function pendingNotifications({ limit = 500 } = {}) {
  if (!isEnabled()) return [];
  const launchCutoff = launchCutoffISO();

  const { rows } = await query(
    `SELECT
       u.id,
       u.telegram,
       COALESCE(u.language, 'en') AS language,
       u.created_at,
       EXISTS(
         SELECT 1 FROM push_subscriptions ps WHERE ps.user_id = u.id
       ) AS has_push
     FROM users u
     WHERE u.welcome50_shown_at IS NULL
       AND u.welcome50_purchased_at IS NULL
       AND COALESCE(u.is_active, true) = true
       AND u.role != 'banned'
       AND u.created_at >= $1::timestamptz
       AND u.created_at <= NOW() - INTERVAL '1 hour'
       AND u.created_at >  NOW() - INTERVAL '3 hours'
       AND NOT EXISTS(
         SELECT 1 FROM user_entitlements ue
          WHERE ue.user_id = u.id
            AND ue.add_on_id = 'prime'
            AND ue.is_lifetime = true
            AND ue.is_consumed = false
       )
     ORDER BY u.created_at ASC
     LIMIT $2`,
    [launchCutoff, limit]
  );
  return rows;
}

module.exports = {
  checkEligibility,
  markShown,
  markPurchased,
  pendingNotifications,
  OFFER_PLAN_ID,
  OFFER_PRICE_USD,
  isEnabled,
};
