#!/usr/bin/env node
/**
 * audit-entitlement-gaps.js
 *
 * One-shot forensic audit of entitlement activation gaps in checkout_payments.
 * Produces a per-row report of three populations:
 *
 *   1. VICTIMS      — confirmed + kind='plan' + no active entitlement for the
 *                     buyer. These need granting now.
 *   2. LATE_ARRIVAL — failed_unconfirmed in last 14d whose USDC later arrived
 *                     on-chain; resurrect to confirmed + fulfil.
 *   3. STALE_REVIEW — needs_review older than 24h with exactly one plausible
 *                     live inflow; auto-attribute.
 *
 * Usage:
 *   node scripts/audit-entitlement-gaps.js            # dry-run; print report only
 *   node scripts/audit-entitlement-gaps.js --execute  # actually grant/resurrect
 *
 * Executed inside the pnptv-bot container so it inherits the same env + DB pool
 * the services use.
 */

'use strict';

require('dotenv').config({ allowEmptyValues: true });

const path = require('path');
const BACKEND_PATH = path.join(__dirname, '..');

const { initializePostgres, query } = require(path.join(BACKEND_PATH, 'config/postgres'));
const { initializeRedis } = require(path.join(BACKEND_PATH, 'config/redis'));

const EXECUTE = process.argv.includes('--execute');

function fmt(row, extra = {}) {
  return {
    id: row.id,
    plan: row.plan_id,
    user: row.pnptv_user_id || `(orphan email: ${row.buyer_email || 'none'})`,
    amount: Number(row.amount_usd),
    status: row.status,
    created: row.created_at,
    fulfilled: row.fulfilled_at,
    reason: row.failure_reason,
    ...extra,
  };
}

/** VICTIM candidates: confirmed, plan kind, no active entitlement for buyer. */
async function findVictims() {
  const { rows } = await query(`
    WITH candidates AS (
      SELECT cp.*
        FROM checkout_payments cp
       WHERE cp.status = 'confirmed'
         AND cp.kind = 'plan'
         AND EXISTS (SELECT 1 FROM plan_add_ons pa WHERE pa.plan_id = cp.plan_id)
    )
    SELECT c.*,
           (SELECT COUNT(*) FROM user_entitlements e
             WHERE e.user_id = c.pnptv_user_id
               AND e.is_consumed = false
               AND (e.is_lifetime = true OR e.expires_at > NOW())) AS active_ents,
           (SELECT COUNT(*) FROM user_entitlements e
             WHERE e.source_payment_id = 'checkout_payment:' || c.id::text) AS linked_ents
      FROM candidates c
     WHERE (
       (c.pnptv_user_id IS NOT NULL
        AND (SELECT COUNT(*) FROM user_entitlements e
              WHERE e.user_id = c.pnptv_user_id
                AND e.is_consumed = false
                AND (e.is_lifetime = true OR e.expires_at > NOW())) = 0)
       OR c.pnptv_user_id IS NULL
     )
     ORDER BY c.created_at ASC
  `);
  return rows;
}

async function repairVictim(row) {
  const svc = require(path.join(BACKEND_PATH, 'services/privyCheckoutService'));

  // Orphans without pnptv_user_id: try to link by buyer_email.
  if (!row.pnptv_user_id) {
    if (!row.buyer_email) {
      return { ok: false, reason: 'orphan_no_email' };
    }
    const { rows: userRows } = await query(
      `SELECT id FROM users WHERE lower(email) = lower($1) LIMIT 1`,
      [row.buyer_email]
    );
    if (userRows.length === 0) {
      return { ok: false, reason: 'no_user_for_buyer_email' };
    }
    await query(
      `UPDATE checkout_payments SET pnptv_user_id = $1 WHERE id = $2`,
      [userRows[0].id, row.id]
    );
    row.pnptv_user_id = userRows[0].id;
  }

  // Release any stale claim so fulfillCheckoutPayment will act.
  await query(
    `UPDATE checkout_payments SET fulfilled_at = NULL WHERE id = $1 AND status = 'confirmed'`,
    [row.id]
  );

  try {
    const res = await svc.fulfillCheckoutPayment(row.id);
    return { ok: !!res.fulfilled, reason: res.reason, result: res };
  } catch (err) {
    return { ok: false, reason: `throw: ${err.message}` };
  }
}

/** LATE_ARRIVAL: failed_unconfirmed in last 14d with a plausible on-chain inflow. */
async function findLateArrivals() {
  const { rows } = await query(`
    SELECT id, plan_id, pnptv_user_id, buyer_email, amount_usd,
           created_at, failure_reason, metadata
      FROM checkout_payments
     WHERE status = 'failed_unconfirmed'
       AND created_at > NOW() - INTERVAL '14 days'
       AND pnptv_user_id IS NOT NULL
       AND (failure_reason IS NULL OR failure_reason NOT ILIKE 'duplicate%')
     ORDER BY created_at ASC
  `);
  return rows;
}

/** STALE_REVIEW: needs_review > 24h with pnptv_user_id. */
async function findStaleReview() {
  const { rows } = await query(`
    SELECT id, plan_id, pnptv_user_id, buyer_email, amount_usd,
           created_at, failure_reason, metadata
      FROM checkout_payments
     WHERE status = 'needs_review'
       AND created_at < NOW() - INTERVAL '24 hours'
       AND pnptv_user_id IS NOT NULL
     ORDER BY created_at ASC
  `);
  return rows;
}

async function main() {
  await initializePostgres();
  try { initializeRedis(); } catch (_) {}

  console.log('='.repeat(72));
  console.log(`audit-entitlement-gaps.js  ${EXECUTE ? '[EXECUTE MODE]' : '[dry-run]'}  ${new Date().toISOString()}`);
  console.log('='.repeat(72));

  // ── 1. Victims ────────────────────────────────────────────────────────────
  const victims = await findVictims();
  console.log(`\n[VICTIMS] confirmed payments with no active entitlement: ${victims.length}`);
  for (const v of victims) {
    console.log(JSON.stringify(fmt(v, { active_ents: v.active_ents, linked_ents: v.linked_ents })));
  }

  if (EXECUTE && victims.length > 0) {
    console.log('\n--- REPAIRING VICTIMS ---');
    for (const v of victims) {
      const result = await repairVictim(v);
      console.log(`[victim ${v.id}] ${result.ok ? 'OK' : 'FAIL'}: ${result.reason || JSON.stringify(result.result)}`);
    }
  }

  // ── 2. Late arrivals ──────────────────────────────────────────────────────
  const late = await findLateArrivals();
  console.log(`\n[LATE_ARRIVAL] failed_unconfirmed (last 14d, has user): ${late.length}`);
  for (const l of late) {
    console.log(JSON.stringify(fmt(l)));
  }

  if (EXECUTE && late.length > 0) {
    console.log('\n--- RUNNING LATE-ARRIVAL SWEEP ---');
    const reconcile = require(path.join(BACKEND_PATH, 'services/privyCheckoutReconcileService'));
    // Runs the same sweep the cron will use, but immediately.
    const n = await reconcile._lateArrivalSweep();
    console.log(`[late-arrival sweep] resurrected ${n} rows`);
  }

  // ── 3. Stale needs_review ────────────────────────────────────────────────
  const stale = await findStaleReview();
  console.log(`\n[STALE_REVIEW] needs_review > 24h (has user): ${stale.length}`);
  for (const s of stale) {
    console.log(JSON.stringify(fmt(s)));
  }

  if (EXECUTE && stale.length > 0) {
    console.log('\n--- RESOLVING STALE NEEDS_REVIEW ---');
    const reconcile = require(path.join(BACKEND_PATH, 'services/privyCheckoutReconcileService'));
    const n = await reconcile._resolveStaleNeedsReview();
    console.log(`[stale-needs_review sweep] resolved ${n} rows`);
  }

  // ── 4. Post-audit health view snapshot ────────────────────────────────────
  const { rows: health } = await query(
    `SELECT health_bucket, COUNT(*)::int AS cnt
       FROM v_payment_fulfillment_health
      GROUP BY health_bucket
      ORDER BY health_bucket`
  );
  console.log('\n[HEALTH VIEW] v_payment_fulfillment_health (last 30d):');
  for (const h of health) console.log(`  ${h.health_bucket.padEnd(28)}  ${h.cnt}`);

  console.log('\nDONE.');
  process.exit(0);
}

main().catch(err => {
  console.error('FATAL', err);
  process.exit(1);
});
