'use strict';

/**
 * flashOfferService.js
 *
 * 2-hour universal flash sale: Lifetime PRIME at $50 for every active user
 * (not limited to the new-signup window that welcome50 covers). Both offers
 * can be live simultaneously; the checkout guard accepts either.
 *
 * Env:
 *   FLASH50_ENABLED   — master kill switch (true|false)
 *   FLASH50_START_AT  — ISO timestamp when the window opens
 *   FLASH50_END_AT    — ISO timestamp when the window closes
 *
 * The same timestamps are served to the frontend so the countdown is
 * authoritative (client-side clock drift is irrelevant — it just computes
 * `endsAt - Date.now()` each tick).
 */

const { query } = require('../config/postgres');
const logger    = require('../utils/logger');

const OFFER_PLAN_ID   = 'lifetime50';
const OFFER_PRICE_USD = 50;

function isEnabled() {
  return String(process.env.FLASH50_ENABLED || '').toLowerCase() === 'true';
}

function windowBounds() {
  const start = process.env.FLASH50_START_AT ? new Date(process.env.FLASH50_START_AT).getTime() : NaN;
  const end   = process.env.FLASH50_END_AT   ? new Date(process.env.FLASH50_END_AT).getTime()   : NaN;
  return { start, end };
}

function isActive() {
  if (!isEnabled()) return false;
  const { start, end } = windowBounds();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
  const now = Date.now();
  return now >= start && now < end;
}

/**
 * Status for a given user. Ineligible if user already owns lifetime PRIME.
 * Window check is identical for everyone; only the already-lifetime filter is
 * per-user so the banner doesn't nag paid members.
 */
async function getStatus(userId) {
  if (!isEnabled()) return { active: false, reason: 'disabled' };
  const { start, end } = windowBounds();
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return { active: false, reason: 'misconfigured' };
  }
  const now = Date.now();
  if (now < start) return { active: false, reason: 'not_yet', starts_at: new Date(start).toISOString() };
  if (now >= end)  return { active: false, reason: 'ended' };

  if (userId) {
    const { rows } = await query(
      `SELECT EXISTS(
         SELECT 1 FROM user_entitlements ue
          WHERE ue.user_id = $1
            AND ue.add_on_id = 'prime'
            AND ue.is_lifetime = true
            AND ue.is_consumed = false
       ) AS has_lifetime`,
      [userId]
    );
    if (rows[0]?.has_lifetime) return { active: false, reason: 'already_lifetime' };
  }

  let plan = null;
  try {
    const PlanModel = require('../models/planModel');
    plan = await PlanModel.getById(OFFER_PLAN_ID);
  } catch (e) {
    logger.warn('[flashOffer] plan load failed', { err: e.message });
  }

  return {
    active:    true,
    starts_at: new Date(start).toISOString(),
    ends_at:   new Date(end).toISOString(),
    price:     OFFER_PRICE_USD,
    offer_id:  'flash50',
    plan_id:   OFFER_PLAN_ID,
    plan,
  };
}

module.exports = {
  isEnabled,
  isActive,
  getStatus,
  OFFER_PLAN_ID,
  OFFER_PRICE_USD,
};
