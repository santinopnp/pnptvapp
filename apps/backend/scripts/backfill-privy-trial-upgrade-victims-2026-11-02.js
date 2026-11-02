'use strict';

/**
 * Backfill script for the trial-upgrade grant-skip bug.
 *
 * Three confirmed checkout_payments landed on-chain but the grant was silently
 * skipped because `_grantEntitlements` saw an active (non-lifetime) entitlement
 * for the same add_on_id and bailed. The pre-check has been corrected to only
 * skip when existing.is_lifetime === true (matching walletCheckoutService).
 *
 * This script re-runs the grant for each known victim. The fixed ON CONFLICT
 * path will correctly flip is_lifetime for the trial rows and extend expires.
 */

const path = require('path');
const { query } = require(path.join(__dirname, '..', 'config', 'postgres'));
const svc = require(path.join(__dirname, '..', 'services', 'privyCheckoutService'));
const PlanModel = require(path.join(__dirname, '..', 'models', 'planModel'));
const logger = require(path.join(__dirname, '..', 'utils', 'logger'));

const VICTIMS = [
  { paymentId: 64, pnptvUserId: '682242a7-63a8-4fef-a4bb-f7aae75d56d0', planId: 'lifetime100',   note: 'godhand2 — trial blocked lifetime100' },
  { paymentId: 53, pnptvUserId: '9253e970-64e4-49f4-b6ed-69a1f72d6b71', planId: 'lifetime-pass', note: 'crisper — yearly50 cross-grant blocked lifetime-pass' },
  { paymentId: 50, pnptvUserId: 'e3e5e0b3-d5df-4640-91ae-0b2305935b3f', planId: 'lifetime-pass', note: 'BARIADITO — trial blocked pnp-member lifetime' },
];

async function main() {
  console.log('backfill start');
  for (const v of VICTIMS) {
    const { rows } = await query(
      `SELECT id, status, tx_hash, pnptv_user_id, plan_id FROM checkout_payments WHERE id = $1`,
      [v.paymentId]
    );
    const pay = rows[0];
    if (!pay) { console.log(`  #${v.paymentId} not found — skip`); continue; }
    if (pay.status !== 'confirmed') { console.log(`  #${v.paymentId} not confirmed (${pay.status}) — skip`); continue; }
    if (String(pay.pnptv_user_id) !== v.pnptvUserId) {
      console.log(`  #${v.paymentId} user mismatch (${pay.pnptv_user_id} vs ${v.pnptvUserId}) — skip`);
      continue;
    }
    if (String(pay.plan_id) !== v.planId) {
      console.log(`  #${v.paymentId} plan mismatch (${pay.plan_id} vs ${v.planId}) — skip`);
      continue;
    }
    const plan = await PlanModel.getById(v.planId);
    if (!plan) { console.log(`  #${v.paymentId} plan ${v.planId} not loaded — skip`); continue; }

    try {
      const result = await svc._grantEntitlements({
        pnptvUserId: v.pnptvUserId,
        plan,
        txHash: pay.tx_hash,
        checkoutPaymentId: v.paymentId,
      });
      await svc._invalidateUserCache(v.pnptvUserId);
      console.log(`  #${v.paymentId} granted — ids=${JSON.stringify(result.ids)} newCount=${result.newGrantCount} :: ${v.note}`);
    } catch (err) {
      console.error(`  #${v.paymentId} FAILED — ${err.message}`);
      logger.error('[backfill] grant failed', { paymentId: v.paymentId, err: err.message, stack: err.stack });
    }
  }
  console.log('backfill done');
  process.exit(0);
}

main().catch((e) => { console.error('fatal:', e); process.exit(1); });
