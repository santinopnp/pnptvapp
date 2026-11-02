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
  const distinct = new Set();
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
          // Candidate: logged in up to 2 hours BEFORE the inflow. Logins after
          // the inflow are ignored — anyone watching the receiver address
          // could otherwise log in right after a payment and be picked.
          if (deltaS >= 0 && deltaS <= PRIVY_CANDIDATE_WINDOW_SECONDS) {
            distinct.add(u.id);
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

  if (!bestMatch) return null;
  return { ...bestMatch, candidateCount: distinct.size };
}

/**
 * Price list used to guess what an orphan inflow paid for. Read from the live
 * plan catalog (active plans); the static hints are only a fallback when the
 * catalog cannot be loaded.
 */
async function _planPriceList() {
  try {
    const PlanModel = require('../models/planModel');
    const plans = await PlanModel.getAll();
    const list = (plans || [])
      .filter(p => p && p.id && Number(p.price) > 0)
      .map(p => ({ id: p.id, gross: Number(p.price) }));
    if (list.length > 0) return list;
  } catch (err) {
    logger.warn('[privyCheckoutOrphan] plan catalog load failed — using static hints', { err: err.message });
  }
  return PLAN_PRICE_HINTS;
}

function _guessPlanFromAmount(amount, priceList = PLAN_PRICE_HINTS) {
  // Find the plan whose price (or gross-up price) is closest; a tie between
  // two different plans at the same distance is ambiguous → 'unknown'.
  let best = null;
  let tie = false;
  for (const p of priceList) {
    const grossUp = p.gross / (1 - 0.039);  // Meld 3.9% gross-up
    const delta = Math.abs(amount - p.gross) / p.gross;
    const grossUpDelta = Math.abs(amount - grossUp) / grossUp;
    const minDelta = Math.min(delta, grossUpDelta);
    if (minDelta <= MATCH_AMOUNT_TOLERANCE) {
      if (!best || minDelta < best.delta - 1e-9) { best = { plan: p.id, delta: minDelta }; tie = false; }
      else if (Math.abs(minDelta - best.delta) <= 1e-9 && p.id !== best.plan) tie = true;
    }
  }
  return best && !tie ? best.plan : 'unknown';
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
       WHERE (
           lower(tx_hash::text) = lower($1)
           OR (status = 'needs_review'
               AND COALESCE(metadata->'candidate_inflows', '[]'::jsonb) ? lower($1))
         )
         OR (
           status IN ('confirmed','pending','legacy_unverified')
           AND (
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
 * A late on-ramp settlement: the buyer's pending row already timed out to
 * failed_unconfirmed, then the USDC arrived. The row tells us exactly who
 * paid, which beats any login-time heuristic. Returns the row id to revive
 * when exactly one buyer has a compatible failed row, else null.
 */
async function _findTimedOutRowForInflow(inflow) {
  const inflowDate = new Date(inflow.timestamp).toISOString();
  const { rows } = await query(
    `SELECT id, COALESCE(pnptv_user_id, privy_user_id) AS buyer
       FROM checkout_payments
      WHERE status = 'failed_unconfirmed'
        AND amount_usd BETWEEN $1 AND $2
        AND created_at BETWEEN $3::timestamptz - interval '${SWEEP_LOOKBACK_HOURS} hours'
                            AND $3::timestamptz + interval '2 minutes'
      ORDER BY created_at DESC`,
    [inflow.amount * (1 - MATCH_AMOUNT_TOLERANCE), inflow.amount * (1 + MATCH_AMOUNT_TOLERANCE), inflowDate]
  );
  if (rows.length === 0) return null;
  const buyers = new Set(rows.map(r => r.buyer));
  return buyers.size === 1 ? rows[0].id : undefined; // undefined = ambiguous
}

async function _insertOrphanRow({ inflow, wallet, planId, pnptvUserId, privyUserId, email, status, metadata }) {
  const { rows: dup } = await query(
    `SELECT 1 FROM checkout_payments WHERE lower(tx_hash::text) = lower($1) LIMIT 1`,
    [inflow.tx_hash]
  );
  if (dup.length > 0) return null;
  // The unique constraint is on lower(tx_hash) (expression index) so ON
  // CONFLICT can't reference it; the SELECT above plus 23505 handling cover it.
  try {
    const { rows } = await query(
      `INSERT INTO checkout_payments
         (tx_hash, plan_id, pnptv_user_id, privy_user_id, amount_usd,
          recipient_address, chain, token, status, created_at, buyer_email, kind, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, 'base', 'USDC', $7, $8, $9, 'plan', $10::jsonb)
       RETURNING id`,
      [
        inflow.tx_hash, planId, pnptvUserId, privyUserId, inflow.amount, wallet, status,
        new Date(inflow.timestamp).toISOString(), email ? email.toLowerCase() : null,
        JSON.stringify({ mode: 'orphan', inflow_from: inflow.from, ...metadata }),
      ]
    );
    return rows[0]?.id || null;
  } catch (err) {
    if (err.code === '23505') return null;
    throw err;
  }
}

async function _slackNeedsReview(inflow, why) {
  try {
    const slackOps = require('./slackOpsService');
    if (!slackOps.notifyPaymentFailed) return;
    await slackOps.notifyPaymentFailed({
      orderId: `ORPHAN-${inflow.tx_hash.slice(0, 10)}`,
      amount: inflow.amount, currency: 'USDC',
      provider: 'On-chain inflow (needs review)',
      reason: `Received $${inflow.amount} at ${new Date(inflow.timestamp).toISOString()} — ${why}. Resolve via POST /api/admin/checkout-payments/:id/resolve.`,
    });
  } catch (err) {
    logger.warn('[privyCheckoutOrphan] slack alert failed', { err: err.message });
  }
}

/**
 * Main entry point. Scheduled every 30 minutes.
 *
 * Attribution order for an inflow with no checkout_payments row:
 *   1. A single buyer's failed_unconfirmed row of the same amount → revive it.
 *   2. Exactly one Privy checkout user verified their email in the 2h BEFORE
 *      the inflow and the amount maps to exactly one plan → confirmed row
 *      (fulfilled now if their PNPtv account exists, else claimable on login).
 *   3. Anything else → needs_review row + Slack; an admin attributes it.
 */
// In-flight guard: prevents concurrent sweeps when a tick runs longer than
// the cron cadence (now */10 — 3× tighter than the previous 7,37). Duplicate
// inflow processing is already guarded at the row level (23505 on insert),
// but overlapping sweeps still double Alchemy spend on slow sweeps.
let _sweepInFlight = false;

async function sweepOrphans() {
  if (_sweepInFlight) {
    logger.warn('[privyCheckoutOrphan] sweep already in flight — skipping this tick');
    return { scanned: 0, orphans: 0, auto_claimed: 0, emailed: 0, unmatchable: 0, review: 0, revived: 0, skipped: 'already_in_flight' };
  }
  _sweepInFlight = true;
  try {
    return await _sweepOrphansInner();
  } finally {
    _sweepInFlight = false;
  }
}

async function _sweepOrphansInner() {
  const started = Date.now();
  const splits = _splitWallets();
  if (splits.length === 0) {
    logger.warn('[privyCheckoutOrphan] no split wallets configured');
    return { scanned: 0, orphans: 0, auto_claimed: 0, emailed: 0, unmatchable: 0, review: 0, revived: 0 };
  }

  const svc = require('./privyCheckoutService');
  const priceList = await _planPriceList();

  let scanned = 0;
  let orphansDetected = 0;
  let autoClaimed = 0;
  let emailed = 0;
  let unmatchable = 0;
  let review = 0;
  let revived = 0;

  for (const wallet of splits) {
    const { ok, transfers } = await _fetchInflows(wallet, SWEEP_LOOKBACK_HOURS);
    if (!ok) continue;

    for (const inflow of transfers) {
      scanned++;
      try {
        if (await _hasMatchingPayment(inflow)) continue;
        orphansDetected++;

        // 1. Late settlement of a timed-out on-ramp row.
        const timedOutId = await _findTimedOutRowForInflow(inflow);
        if (timedOutId) {
          const { rowCount } = await query(
            `UPDATE checkout_payments
                SET status = 'confirmed', tx_hash = $1, amount_usd = $2,
                    metadata = metadata || jsonb_build_object('synthetic_tx_hash', tx_hash, 'late_settlement', true)
              WHERE id = $3 AND status = 'failed_unconfirmed'`,
            [inflow.tx_hash, inflow.amount, timedOutId]
          );
          if (rowCount) {
            const r = await svc.fulfillCheckoutPayment(timedOutId);
            if (r.fulfilled) autoClaimed++;
            revived++;
            logger.info('[privyCheckoutOrphan] revived timed-out payment with late inflow', {
              checkoutPaymentId: timedOutId, tx: inflow.tx_hash, amount: inflow.amount,
            });
          }
          continue;
        }
        if (timedOutId === undefined) {
          const id = await _insertOrphanRow({
            inflow, wallet, planId: 'unknown', pnptvUserId: null, privyUserId: null, email: null,
            status: 'needs_review', metadata: { review_reason: 'several_timed_out_buyers' },
          });
          if (id) { review++; await _slackNeedsReview(inflow, 'several timed-out payments from different buyers match this amount'); }
          continue;
        }

        // 2. Login-time heuristic — only when unambiguous.
        const privyCandidate = await _findPrivyUserForInflow(inflow.timestamp);
        const planGuess = _guessPlanFromAmount(inflow.amount, priceList);

        if (!privyCandidate) {
          logger.warn('[privyCheckoutOrphan] unmatchable orphan', {
            tx: inflow.tx_hash, amount: inflow.amount, timestamp: new Date(inflow.timestamp).toISOString(),
          });
          const id = await _insertOrphanRow({
            inflow, wallet, planId: planGuess, pnptvUserId: null, privyUserId: null, email: null,
            status: 'needs_review', metadata: { review_reason: 'no_privy_candidate' },
          });
          if (id) await _slackAlertUnmatchable(inflow);
          unmatchable++;
          continue;
        }

        if (privyCandidate.candidateCount !== 1 || planGuess === 'unknown') {
          const why = privyCandidate.candidateCount !== 1
            ? `${privyCandidate.candidateCount} checkout users logged in before it`
            : 'amount does not map to exactly one plan';
          const id = await _insertOrphanRow({
            inflow, wallet, planId: planGuess, pnptvUserId: null, privyUserId: privyCandidate.privy_id,
            email: null, status: 'needs_review',
            metadata: { review_reason: why, suggested_email: privyCandidate.email, suggested_privy_id: privyCandidate.privy_id },
          });
          if (id) { review++; await _slackNeedsReview(inflow, why); }
          continue;
        }

        const { rows: userRows } = await query(
          `SELECT id, username, email FROM users WHERE lower(email) = lower($1) AND COALESCE(is_deleted, false) = false LIMIT 1`,
          [privyCandidate.email]
        );
        const pnptvUser = userRows[0] || null;

        const paymentId = await _insertOrphanRow({
          inflow, wallet, planId: planGuess, pnptvUserId: pnptvUser ? pnptvUser.id : null,
          privyUserId: privyCandidate.privy_id, email: privyCandidate.email, status: 'confirmed',
          metadata: { attribution: 'privy_login_time' },
        });
        if (!paymentId) continue;

        if (pnptvUser) {
          try {
            const r = await svc.fulfillCheckoutPayment(paymentId, { sendReceipt: false });
            if (r.fulfilled) autoClaimed++;
          } catch (err) {
            logger.error('[privyCheckoutOrphan] auto-grant failed (reconciler will retry)', { err: err.message });
          }
        }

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
      } catch (err) {
        logger.error('[privyCheckoutOrphan] inflow processing failed', { tx: inflow.tx_hash, err: err.message });
      }
    }
  }

  const durationMs = Date.now() - started;
  if (orphansDetected > 0) {
    logger.info('[privyCheckoutOrphan] sweep complete', {
      scanned, orphans: orphansDetected, auto_claimed: autoClaimed, emailed, unmatchable, review, revived, durationMs,
    });
  }
  return { scanned, orphans: orphansDetected, auto_claimed: autoClaimed, emailed, unmatchable, review, revived };
}

module.exports = {
  sweepOrphans,
  _guessPlanFromAmount,
};
