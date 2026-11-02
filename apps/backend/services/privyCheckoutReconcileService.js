'use strict';

const { query } = require('../config/postgres');
const logger = require('../utils/logger');
const PlanModel = require('../models/planModel');

const USDC_BASE   = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const USDC_DECIMALS = 6;
const SLIPPAGE_TOLERANCE = 0.05; // 5% — on-ramp fees eat 2-4%
const PENDING_TIMEOUT_MS = 2 * 60 * 60 * 1000; // 2 hours → mark failed
const MATCH_WINDOW_MS = 2 * 60 * 60 * 1000; // match inflows within 2h of record

/**
 * Query Alchemy for USDC inflows to a receiver on Base.
 * Returns { ok: true, transfers: [{tx_hash, from, amount, timestamp}] } or { ok: false }.
 */
async function _fetchUsdcInflows(receiverAddress, lookbackMinutes = 180) {
  const apiKey = process.env.ALCHEMY_API_KEY;
  if (!apiKey) return { ok: false, reason: 'alchemy_not_configured', transfers: [] };

  const url = `https://base-mainnet.g.alchemy.com/v2/${apiKey}`;
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1,
        method: 'alchemy_getAssetTransfers',
        params: [{
          toAddress: receiverAddress,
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
    const transfers = (j.result?.transfers || []).map(t => ({
      tx_hash: t.hash,
      from: t.from,
      amount: Number(t.value),
      timestamp: Date.parse(t.metadata?.blockTimestamp || 0),
    }));
    const cutoff = Date.now() - lookbackMinutes * 60 * 1000;
    return { ok: true, transfers: transfers.filter(t => t.timestamp >= cutoff) };
  } catch (err) {
    logger.warn('[privyCheckoutReconcile] alchemy fetch failed', { err: err.message, receiverAddress });
    return { ok: false, reason: 'rpc_failed', transfers: [] };
  }
}

/**
 * Match a pending payment against a list of inflows.
 * Returns the first inflow where:
 *   - amount is within SLIPPAGE_TOLERANCE of the expected amount
 *   - timestamp is within MATCH_WINDOW_MS of the payment's created_at
 *   - the inflow hasn't been consumed by another payment yet
 */
function _findMatchingInflow(payment, inflows, consumed) {
  const expected = Number(payment.amount_usd);
  const createdAt = new Date(payment.created_at).getTime();
  for (const inflow of inflows) {
    if (consumed.has(inflow.tx_hash)) continue;
    const delta = Math.abs(inflow.amount - expected) / expected;
    if (delta > SLIPPAGE_TOLERANCE) continue;
    const timeDelta = Math.abs(inflow.timestamp - createdAt);
    if (timeDelta > MATCH_WINDOW_MS) continue;
    return inflow;
  }
  return null;
}

/**
 * Promote a pending payment to confirmed: update row, grant entitlements,
 * send receipt email, fire finalization side-effects.
 */
async function _promoteToConfirmed(payment, inflow) {
  const svc = require('./privyCheckoutService');

  // Update row: swap synthetic tx_hash for real one, mark confirmed.
  // We keep the ORIGINAL tx_hash in a notes column if present; for now,
  // just overwrite — the amount + recipient + time still identify the row.
  // Only the pass that actually flips pending → confirmed may grant. Two
  // schedulers (node-cron + BullMQ) can run this concurrently; without the
  // rowCount check both would grant and double-extend the entitlement.
  let rowCount = 0;
  try {
    ({ rowCount } = await query(
      `UPDATE checkout_payments
         SET tx_hash = $1,
             status  = 'confirmed',
             amount_usd = $2
       WHERE id = $3 AND status = 'pending'`,
      [inflow.tx_hash, inflow.amount, payment.id]
    ));
  } catch (err) {
    if (err.code === '23505') {
      // Real tx hash already recorded on another row (orphan sweep or a
      // direct on-chain verify). Leave this row pending; it will time out
      // and surface in Slack for manual review instead of double-granting.
      logger.warn('[privyCheckoutReconcile] inflow tx already recorded on another row — skipping', {
        paymentId: payment.id, txHash: inflow.tx_hash,
      });
      return false;
    }
    throw err;
  }
  if (!rowCount) {
    logger.info('[privyCheckoutReconcile] payment no longer pending — another pass promoted it', {
      paymentId: payment.id,
    });
    return false;
  }

  // Grant entitlements (if pnptv user is known).
  let entitlementIds = [];
  if (payment.pnptv_user_id) {
    try {
      const plan = await PlanModel.getById(payment.plan_id);
      if (plan) {
        const grantResult = await svc._grantEntitlements({
          pnptvUserId: payment.pnptv_user_id,
          plan,
          txHash: inflow.tx_hash,
          checkoutPaymentId: payment.id,
        });
        entitlementIds = grantResult.ids;
        await svc._invalidateUserCache(payment.pnptv_user_id);

        // Fire-and-forget receipt email.
        setImmediate(async () => {
          try {
            const { rows: uRows } = await query(
              'SELECT email, username, language FROM users WHERE id = $1 LIMIT 1',
              [String(payment.pnptv_user_id)]
            );
            const u = uRows[0];
            if (!u?.email) return;
            const emailSvc = require('./emailservice');
            if (await emailSvc.isSuppressed(u.email)) return;
            const addOns = Array.isArray(plan.addOns) ? plan.addOns : [];
            const isLifetime = addOns.some(a => a.is_lifetime === true);
            const durationDays = isLifetime
              ? null
              : (addOns[0]?.duration_days || plan.duration_days || plan.duration || 30);
            const expiryDate = (!isLifetime && durationDays)
              ? new Date(Date.now() + Number(durationDays) * 86400 * 1000)
              : null;
            await emailSvc.sendPurchaseConfirmationEmail({
              to: u.email,
              customerName: u.username || 'Member',
              planName: plan.name,
              amount: inflow.amount,
              currency: 'USD',
              transactionId: inflow.tx_hash,
              provider: 'privy_checkout_onramp',
              language: u.language || 'en',
              expiryDate,
              isLifetime,
            });
          } catch (err) {
            logger.warn('[privyCheckoutReconcile] receipt email failed', { paymentId: payment.id, err: err.message });
          }
        });

        // Fire side-effects (Zoho, split, Slack).
        svc.finalizeConfirmedPayment({
          checkoutPaymentId: payment.id,
          txHashForRecord: inflow.tx_hash,
          plan,
          planId: payment.plan_id,
          pnptvUserId: payment.pnptv_user_id,
          privyUserId: payment.privy_user_id,
          email: payment.buyer_email,
          receivedUsd: inflow.amount,
          isOnramp: true,
        });
      }
    } catch (err) {
      logger.error('[privyCheckoutReconcile] grant failed on confirm', {
        paymentId: payment.id, pnptvUserId: payment.pnptv_user_id, err: err.message,
      });
    }
  }

  logger.info('[privyCheckoutReconcile] pending → confirmed', {
    paymentId: payment.id,
    pnptvUserId: payment.pnptv_user_id,
    txHash: inflow.tx_hash,
    amount: inflow.amount,
    entitlementIds,
  });
  return true;
}

/**
 * Mark a pending payment as failed after the timeout window expires.
 * Alerts Santino via Slack. No entitlements to revoke (none were granted).
 */
async function _markTimedOut(payment) {
  await query(
    `UPDATE checkout_payments SET status = 'failed_unconfirmed'
       WHERE id = $1 AND status = 'pending'`,
    [payment.id]
  );
  logger.warn('[privyCheckoutReconcile] pending → failed_unconfirmed (timeout)', {
    paymentId: payment.id, buyerEmail: payment.buyer_email, amountUsd: payment.amount_usd,
  });
  setImmediate(async () => {
    try {
      const slackOps = require('./slackOpsService');
      if (slackOps.notifyPaymentFailed) {
        await slackOps.notifyPaymentFailed({
          orderId: `PNP-${payment.id}`,
          userId: payment.pnptv_user_id || payment.buyer_email || payment.privy_user_id,
          amount: payment.amount_usd,
          currency: 'USD',
          plan: payment.plan_id,
          reason: 'on-chain USDC never arrived (2h timeout)',
        });
      }
    } catch (err) {
      logger.warn('[privyCheckoutReconcile] slack timeout notify failed', { err: err.message });
    }
  });
}

/**
 * Main reconciliation pass. Called by BullMQ cron every 2 minutes.
 * 1. Load all pending payments (not timed out yet)
 * 2. Fetch recent inflows to Carlos's wallet
 * 3. For each pending, find a matching inflow → promote to confirmed
 * 4. For each pending older than PENDING_TIMEOUT_MS → mark failed_unconfirmed
 */
async function reconcilePendingPayments() {
  const startedAt = Date.now();
  const receiver = (process.env.PRIVY_SPLIT_CARLOS_ADDRESS || '').toLowerCase();
  if (!receiver) {
    logger.warn('[privyCheckoutReconcile] PRIVY_SPLIT_CARLOS_ADDRESS not set — skipping');
    return { confirmed: 0, failed: 0, pending: 0 };
  }

  // Load pending payments created in the last 4 hours (anything older is
  // already stale; we only need to decide confirmed vs timeout for recent).
  const { rows: pending } = await query(
    `SELECT id, tx_hash, plan_id, pnptv_user_id, privy_user_id,
            amount_usd, recipient_address, buyer_email, created_at
       FROM checkout_payments
      WHERE status = 'pending'
        AND created_at > NOW() - INTERVAL '4 hours'
      ORDER BY created_at ASC`
  );

  if (pending.length === 0) {
    return { confirmed: 0, failed: 0, pending: 0 };
  }

  const { ok, transfers } = await _fetchUsdcInflows(receiver, 240);
  if (!ok) {
    logger.warn('[privyCheckoutReconcile] alchemy unavailable — skipping this pass');
    return { confirmed: 0, failed: 0, pending: pending.length };
  }

  // Already-consumed inflows (used by prior reconciliation passes).
  // tx_hashes of confirmed records are our "consumed" set.
  const { rows: consumedRows } = await query(
    `SELECT tx_hash FROM checkout_payments
       WHERE status = 'confirmed'
         AND tx_hash = ANY($1::text[])`,
    [transfers.map(t => t.tx_hash)]
  );
  const consumed = new Set(consumedRows.map(r => r.tx_hash));

  let confirmed = 0;
  let failed = 0;
  const now = Date.now();

  for (const payment of pending) {
    // Isolate each payment so one bad row cannot abort the whole pass.
    try {
      const inflow = _findMatchingInflow(payment, transfers, consumed);
      if (inflow) {
        consumed.add(inflow.tx_hash);
        if (await _promoteToConfirmed(payment, inflow)) confirmed++;
        continue;
      }
      const age = now - new Date(payment.created_at).getTime();
      if (age > PENDING_TIMEOUT_MS) {
        await _markTimedOut(payment);
        failed++;
      }
    } catch (err) {
      logger.error('[privyCheckoutReconcile] payment reconcile failed', {
        paymentId: payment.id, err: err.message,
      });
    }
  }

  const durationMs = Date.now() - startedAt;
  logger.info('[privyCheckoutReconcile] pass complete', {
    pending: pending.length, confirmed, failed, durationMs,
  });
  return { confirmed, failed, pending: pending.length };
}

module.exports = {
  reconcilePendingPayments,
  _findMatchingInflow,
};
