'use strict';

/**
 * Privy Checkout Orphan Sweep
 *
 * Scans on-chain USDC inflows to the 4 Privy split wallets and detects "orphans"
 * — inflows with NO matching checkout_payments row. These happen when:
 *   - The user closes the browser tab between `depositFunds` resolving and our
 *     `/api/checkout/verify` call firing.
 *   - A network error eats the verify call client-side.
 *   - Privy's SDK silently fails to invoke our frontend callback.
 *
 * For each orphan:
 *   1. Query Privy CHECKOUT user list, pick the user whose last email verification
 *      is closest to the inflow timestamp (±2h window).
 *   2. If that email already matches a PNPtv user → auto-create a confirmed
 *      checkout_payments row AND fire the existing claim flow → entitlements
 *      grant immediately. Email + Slack confirmation.
 *   3. If no PNPtv user has that email yet → create a checkout_payments row
 *      with pnptv_user_id=NULL and buyer_email set. The existing claim flow
 *      (on registration / login / change-email) will pick it up automatically.
 *      Email the orphan user with instructions to update their account.
 *   4. If no Privy candidate within window → Slack alert for manual review.
 */

const { query } = require('../config/postgres');
const logger = require('../utils/logger');

const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const USDC_DECIMALS = 6;
const MATCH_AMOUNT_TOLERANCE = 0.10;      // 10% — Meld fees can be 2-11%
const MATCH_TIME_WINDOW_MS = 2 * 60 * 60 * 1000;  // 2 hours
const SWEEP_LOOKBACK_HOURS = 48;
const PRIVY_CANDIDATE_WINDOW_SECONDS = 2 * 60 * 60; // user logged in within 2h of inflow

const PLAN_PRICE_HINTS = [
  { id: 'member_monthly',       gross: 9.99 },
  { id: 'prime-week-pass-7d',   gross: 14.99 },
  { id: 'monthly-pass-promo-15', gross: 15.00 },
  { id: 'monthly-pass',         gross: 24.99 },
  { id: 'yearly50',             gross: 50.00 },
  { id: 'lifetime-pass',        gross: 99.99 },
  { id: 'prime-diamond-pass-365d', gross: 99.99 },
  { id: 'lifetime100',          gross: 100.00 },
  { id: 'prime-lifetime-249',   gross: 249.99 },
];

function _splitWallets() {
  return [
    (process.env.PRIVY_SPLIT_CARLOS_ADDRESS      || '').toLowerCase(),
    (process.env.PRIVY_SPLIT_MOISES_ADDRESS      || '').toLowerCase(),
    (process.env.PRIVY_SPLIT_TREASURY_ADDRESS    || '').toLowerCase(),
    (process.env.PRIVY_SPLIT_REINVERSION_ADDRESS || '').toLowerCase(),
  ].filter(Boolean);
}

/**
 * Owner-controlled wallets that may transfer USDC to split wallets for
 * operational reasons (topping up, reinvesting, treasury moves). These are
 * NOT user payments and must be excluded from the orphan sweep.
 *
 * The list combines:
 *   - CRYPTO_RECEIVING_ADDRESS (current Santino personal wallet)
 *   - Historical personal/owner wallets that have sent to Carlos split
 *     before rotation. Add new ones here when the ignore filter misses a
 *     true-negative (an inflow that the sweep flags but isn't a user payment).
 */
function _internalFromWallets() {
  const envAddr = (process.env.CRYPTO_RECEIVING_ADDRESS || '').toLowerCase();
  const historical = [
    '0xd74b4d6b535676dadbcbf4efd0572871de032cc8', // Santino personal, pre-rotation
  ];
  return [envAddr, ...historical].filter(Boolean);
}

/**
 * Fetch all USDC inflows to a given address on Base in the last `hours`.
 * Filters out intra-split transfers (one of our wallets sending to another).
 */
async function _fetchInflows(address, hours = SWEEP_LOOKBACK_HOURS) {
  const apiKey = process.env.ALCHEMY_API_KEY;
  if (!apiKey) return { ok: false, reason: 'alchemy_not_configured', transfers: [] };
  const url = `https://base-mainnet.g.alchemy.com/v2/${apiKey}`;
  const ignore = new Set([..._splitWallets(), ..._internalFromWallets()]);
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1,
        method: 'alchemy_getAssetTransfers',
        params: [{
          toAddress: address,
          contractAddresses: [USDC_BASE],
          category: ['erc20'],
          withMetadata: true,
          excludeZeroValue: true,
          maxCount: '0x32',
          order: 'desc',
        }],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const j = await r.json();
    const cutoff = Date.now() - hours * 3600 * 1000;
    const transfers = (j.result?.transfers || [])
      .map(t => ({
        tx_hash: t.hash,
        from: (t.from || '').toLowerCase(),
        amount: Number(t.value),
        timestamp: Date.parse(t.metadata?.blockTimestamp || 0),
      }))
      .filter(t => t.timestamp >= cutoff)
      .filter(t => !ignore.has(t.from)); // ignore internal split moves and owner topups
    return { ok: true, transfers };
  } catch (err) {
    logger.warn('[privyCheckoutOrphan] alchemy fetch failed', { err: err.message, address });
    return { ok: false, reason: 'rpc_failed', transfers: [] };
  }
}

/**
 * Query Privy CHECKOUT API for the user whose latest_verified_at is closest
 * to the inflow timestamp (within window). Returns email or null.
 */
async function _findPrivyUserForInflow(inflowTimestampMs) {
  const appId  = process.env.PRIVY_CHECKOUT_APP_ID || process.env.VITE_PRIVY_CHECKOUT_APP_ID;
  const secret = process.env.PRIVY_CHECKOUT_APP_SECRET;
  if (!appId || !secret) return null;

  const auth = Buffer.from(`${appId}:${secret}`).toString('base64');
  let cursor = null;
  let bestMatch = null;  // { email, delta_s }
  const inflowSec = Math.floor(inflowTimestampMs / 1000);

  for (let page = 0; page < 20; page++) {
    const qs = new URLSearchParams({ limit: '100' });
    if (cursor) qs.set('cursor', cursor);
    try {
      const r = await fetch(`https://api.privy.io/v1/users?${qs}`, {
        headers: { 'Authorization': `Basic ${auth}`, 'privy-app-id': appId },
        signal: AbortSignal.timeout(15_000),
      });
      const j = await r.json();
      const users = j.data || [];
      if (users.length === 0) break;

      for (const u of users) {
        for (const acc of (u.linked_accounts || [])) {
          if (acc.type !== 'email') continue;
          const verified = acc.latest_verified_at || acc.verified_at;
          if (!verified) continue;
          const deltaS = inflowSec - verified;
          // Candidate: logged in within ±30 min after OR up to 2 hours before inflow
          if (deltaS >= -1800 && deltaS <= PRIVY_CANDIDATE_WINDOW_SECONDS) {
            if (!bestMatch || Math.abs(deltaS) < Math.abs(bestMatch.delta_s)) {
              bestMatch = { email: acc.address, delta_s: deltaS, privy_id: u.id };
            }
          }
        }
      }
      cursor = j.next_cursor;
      if (!cursor) break;
    } catch (err) {
      logger.warn('[privyCheckoutOrphan] privy user lookup failed', { err: err.message });
      break;
    }
  }

  return bestMatch;
}

function _guessPlanFromAmount(amount) {
  // Find the plan whose gross-up amount is closest and within 10% tolerance.
  let best = null;
  for (const p of PLAN_PRICE_HINTS) {
    const grossUp = p.gross / (1 - 0.039);  // Meld 3.9% gross-up
    const delta = Math.abs(amount - p.gross) / p.gross;
    const grossUpDelta = Math.abs(amount - grossUp) / grossUp;
    const minDelta = Math.min(delta, grossUpDelta);
    if (minDelta <= MATCH_AMOUNT_TOLERANCE) {
      if (!best || minDelta < best.delta) best = { plan: p.id, delta: minDelta };
    }
  }
  return best?.plan || 'unknown';
}

/**
 * Check if this inflow is already represented in checkout_payments
 * (within tolerance). Covers both the pending-reconcile path (where the
 * reconcile worker would eventually promote) and already-confirmed rows.
 */
async function _hasMatchingPayment(inflow) {
  // Primary match: exact tx_hash. On-chain hashes are unique globally.
  // Secondary match: amount+time within a TIGHT 10-min window — this catches
  // legacy_unverified rows (synthetic tx_hash from pre-reconcile era) whose
  // amount+time align with a real inflow. We deliberately keep the window
  // short so that two real same-amount payments by one user minutes apart
  // (e.g. 2× prime-week-pass) are NOT collapsed into one.
  const inflowDate = new Date(inflow.timestamp).toISOString();
  const amtLow  = inflow.amount * (1 - MATCH_AMOUNT_TOLERANCE);
  const amtHigh = inflow.amount * (1 + MATCH_AMOUNT_TOLERANCE);
  const { rows } = await query(
    `SELECT id FROM checkout_payments
       WHERE status IN ('confirmed','pending','legacy_unverified')
         AND (
           lower(tx_hash::text) = lower($1)
           OR (
             amount_usd BETWEEN $2 AND $3
             AND created_at BETWEEN $4::timestamptz - interval '10 minutes'
                                 AND $4::timestamptz + interval '10 minutes'
           )
         )
       LIMIT 1`,
    [inflow.tx_hash, amtLow, amtHigh, inflowDate]
  );
  return rows.length > 0;
}

async function _emailOrphanInstructions({ email, amount, inflowDate, planGuess, pnptvUsername, pnptvUserId }) {
  const emailSvc = require('./emailservice');
  const dateStr = new Date(inflowDate).toUTCString().replace(':00 GMT', ' GMT');
  if (pnptvUserId) {
    // Already linked — grant was done. Send receipt-style confirmation.
    const html = `<p>Hi ${pnptvUsername || 'there'},</p>
<p>Good news — we received your on-chain payment of <strong>$${amount.toFixed(2)}</strong> on <strong>${dateStr}</strong> and matched it to your account.</p>
<p>Your access is now active. Jump in: <a href="https://pnptv.app">https://pnptv.app</a></p>
<p>Sorry if there was any delay — we've improved our matching so this is automatic going forward.</p>
<p>— PNPtv</p>`;
    await emailSvc.send({
      to: email,
      subject: 'Your PNPtv payment is active',
      html, text: html.replace(/<[^>]+>/g, ''),
    });
  } else {
    const html = `<p>Hi,</p>
<p>We received an on-chain payment of <strong>$${amount.toFixed(2)}</strong> on <strong>${dateStr}</strong> that looks like it was for <strong>${planGuess}</strong> on PNPtv, but we can't find a PNPtv account linked to this email yet.</p>
<p>To automatically activate your access:</p>
<ol>
<li>Go to <a href="https://pnptv.app">https://pnptv.app</a>, log in or sign up.</li>
<li>Go to Settings → Account and set your email to: <strong>${email}</strong></li>
</ol>
<p>Your plan will activate automatically. If this payment wasn't yours, just ignore this email.</p>
<p>— PNPtv</p>`;
    await emailSvc.send({
      to: email,
      subject: 'Activate your PNPtv access — link your email',
      html, text: html.replace(/<[^>]+>/g, ''),
    });
  }
}

async function _slackAlertUnmatchable(inflow) {
  try {
    const slackOps = require('./slackOpsService');
    if (!slackOps.notifyPaymentFailed) return;
    await slackOps.notifyPaymentFailed({
      orderId: `ORPHAN-${inflow.tx_hash.slice(0, 10)}`,
      amount: inflow.amount, currency: 'USDC',
      provider: 'On-chain inflow (no match)',
      reason: `Received $${inflow.amount} at ${new Date(inflow.timestamp).toISOString()} but no Privy user matches the time window. Manual review needed.`,
    });
  } catch (err) {
    logger.warn('[privyCheckoutOrphan] slack alert failed', { err: err.message });
  }
}

/**
 * Main entry point. Called by cron (daily).
 */
async function sweepOrphans() {
  const started = Date.now();
  const splits = _splitWallets();
  if (splits.length === 0) {
    logger.warn('[privyCheckoutOrphan] no split wallets configured');
    return { scanned: 0, orphans: 0, auto_claimed: 0, emailed: 0, unmatchable: 0 };
  }

  let scanned = 0;
  let orphansDetected = 0;
  let autoClaimed = 0;
  let emailed = 0;
  let unmatchable = 0;

  for (const wallet of splits) {
    const { ok, transfers } = await _fetchInflows(wallet, SWEEP_LOOKBACK_HOURS);
    if (!ok) continue;

    for (const inflow of transfers) {
      scanned++;
      if (await _hasMatchingPayment(inflow)) continue;

      orphansDetected++;
      const privyCandidate = await _findPrivyUserForInflow(inflow.timestamp);

      if (!privyCandidate) {
        logger.warn('[privyCheckoutOrphan] unmatchable orphan', {
          tx: inflow.tx_hash, amount: inflow.amount, timestamp: new Date(inflow.timestamp).toISOString(),
        });
        await _slackAlertUnmatchable(inflow);
        unmatchable++;
        continue;
      }

      // Find PNPtv user by email
      const { rows: userRows } = await query(
        `SELECT id, username, email FROM users WHERE lower(email) = lower($1) AND COALESCE(is_deleted, false) = false LIMIT 1`,
        [privyCandidate.email]
      );
      const pnptvUser = userRows[0] || null;
      const planGuess = _guessPlanFromAmount(inflow.amount);

      // Create a checkout_payments row. The unique constraint is on
      // lower(tx_hash::text) (an expression index), which ON CONFLICT can't
      // reference directly — pre-check with a SELECT instead.
      try {
        const { rows: dup } = await query(
          `SELECT 1 FROM checkout_payments WHERE lower(tx_hash::text) = lower($1) LIMIT 1`,
          [inflow.tx_hash]
        );
        if (dup.length > 0) {
          logger.info('[privyCheckoutOrphan] tx_hash already recorded — skipping', { tx: inflow.tx_hash });
          continue;
        }
        await query(
          `INSERT INTO checkout_payments
             (tx_hash, plan_id, pnptv_user_id, privy_user_id, amount_usd,
              recipient_address, chain, token, status, created_at, buyer_email)
           VALUES ($1, $2, $3, $4, $5, $6, 'base', 'USDC', 'confirmed', $7, $8)`,
          [
            inflow.tx_hash,
            planGuess,
            pnptvUser ? pnptvUser.id : null,
            privyCandidate.privy_id,
            inflow.amount,
            wallet,
            new Date(inflow.timestamp).toISOString(),
            privyCandidate.email.toLowerCase(),
          ]
        );
      } catch (err) {
        logger.warn('[privyCheckoutOrphan] insert failed', { err: err.message, tx: inflow.tx_hash });
        continue;
      }

      // If linked user exists — grant entitlements directly.
      // We can't call claimPendingCheckoutPayments here because that function
      // only picks up rows WHERE pnptv_user_id IS NULL (the "legacy orphan
      // adopted on login" path). Our row already has pnptv_user_id set.
      if (pnptvUser) {
        try {
          const PlanModel = require('../models/planModel');
          const plan = await PlanModel.getById(planGuess);
          if (plan && plan.active && Array.isArray(plan.addOns) && plan.addOns.length > 0) {
            const svc = require('./privyCheckoutService');
            // Fetch the row id we just inserted
            const { rows: insertedRows } = await query(
              `SELECT id FROM checkout_payments WHERE lower(tx_hash::text) = lower($1) LIMIT 1`,
              [inflow.tx_hash]
            );
            const paymentId = insertedRows[0]?.id || null;
            await svc._grantEntitlements({
              pnptvUserId: pnptvUser.id,
              plan,
              txHash: inflow.tx_hash,
              checkoutPaymentId: paymentId,
            });
            await svc._invalidateUserCache(pnptvUser.id);
            autoClaimed++;
            logger.info('[privyCheckoutOrphan] auto-granted for linked user', {
              pnptvUserId: pnptvUser.id, email: pnptvUser.email,
              amount: inflow.amount, tx: inflow.tx_hash, plan: planGuess,
            });
          } else {
            logger.warn('[privyCheckoutOrphan] cannot auto-grant — plan unknown', {
              planGuess, email: pnptvUser.email, tx: inflow.tx_hash,
            });
          }
        } catch (err) {
          logger.error('[privyCheckoutOrphan] auto-grant failed', { err: err.message, stack: err.stack });
        }
      }

      // Email the user with context
      try {
        await _emailOrphanInstructions({
          email: privyCandidate.email,
          amount: inflow.amount,
          inflowDate: inflow.timestamp,
          planGuess,
          pnptvUsername: pnptvUser?.username,
          pnptvUserId: pnptvUser?.id,
        });
        emailed++;
      } catch (err) {
        logger.warn('[privyCheckoutOrphan] email send failed', { err: err.message, email: privyCandidate.email });
      }
    }
  }

  const durationMs = Date.now() - started;
  if (orphansDetected > 0) {
    logger.info('[privyCheckoutOrphan] sweep complete', {
      scanned, orphans: orphansDetected, auto_claimed: autoClaimed, emailed, unmatchable, durationMs,
    });
  }
  return { scanned, orphans: orphansDetected, auto_claimed: autoClaimed, emailed, unmatchable };
}

module.exports = {
  sweepOrphans,
};
