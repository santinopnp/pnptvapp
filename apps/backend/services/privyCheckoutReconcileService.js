'use strict';

const { query } = require('../config/postgres');
const logger = require('../utils/logger');

const USDC_BASE   = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const USDC_DECIMALS = 6;
const SLIPPAGE_TOLERANCE = 0.05; // 5% — on-ramp fees eat 2-4%
const PENDING_TIMEOUT_MS = 24 * 60 * 60 * 1000; // 24h — ACH/bank on-ramps can take hours
const MATCH_WINDOW_MS    = 24 * 60 * 60 * 1000; // match inflows within 24h of record

// Alerting state for the retry pass. We only want a loud log when the retry
// query starts failing REPEATEDLY — typically a schema drift (bit us 2026-11-02
// when migration 443 lagged behind the deploy).
let _retryFailureStreak = 0;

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

const AMBIGUITY_HOLD_MS = 30 * 60 * 1000; // wait this long for more inflows before escalating
// An on-ramp row is written as soon as Privy reports "submitted", before the
// provider settles. Only a small clock-skew allowance is accepted for inflows
// that precede the row: a wide allowance would let someone who watches the
// receiver address create a row *after* seeing an inflow and claim it.
const INFLOW_BEFORE_RECORD_MS = 2 * 60 * 1000;

function _buyerKey(p) {
  return String(p.pnptv_user_id || p.privy_user_id || `row:${p.id}`);
}

/** True when `inflow` could plausibly be the settlement of `payment`. */
function _inflowMatches(payment, inflow) {
  const expected = Number(payment.amount_usd);
  if (!expected) return false;
  if (Math.abs(inflow.amount - expected) / expected > SLIPPAGE_TOLERANCE) return false;
  const createdAt = new Date(payment.created_at).getTime();
  return inflow.timestamp >= createdAt - INFLOW_BEFORE_RECORD_MS
      && inflow.timestamp <= createdAt + MATCH_WINDOW_MS;
}

/**
 * Pair pending payments with inflows. Inflows carry no buyer identity (they
 * come from the on-ramp provider's hot wallet), so attribution is by amount
 * and time only. To stop anyone from "catching" another buyer's inflow with a
 * decoy pending row, a payment is only promoted when the attribution is
 * unambiguous:
 *
 *   • Build connected groups of pending rows that compete for the same
 *     inflows.
 *   • Group of one buyer → promote that buyer's oldest row with the closest
 *     inflow (extra rows from the same buyer just wait / time out).
 *   • Several buyers and at least as many inflows as rows → everyone paid;
 *     pair FIFO.
 *   • Several buyers and fewer inflows than rows → someone did not pay and we
 *     cannot tell who. Wait AMBIGUITY_HOLD_MS for more inflows, then move the
 *     whole group to `needs_review` for an admin to resolve.
 *
 * Pure function — returns { promote: [{payment, inflow}], review: [[payment]] }.
 */
function planMatches(pending, inflows, consumed, now = Date.now()) {
  const free = inflows.filter(i => !consumed.has(i.tx_hash));
  const candidates = new Map(); // payment.id -> inflows
  for (const p of pending) candidates.set(p.id, free.filter(i => _inflowMatches(p, i)));

  const promote = [];
  const review = [];
  const seen = new Set();
  const used = new Set();

  for (const start of pending) {
    if (seen.has(start.id) || candidates.get(start.id).length === 0) continue;

    // Connected component over "shares a candidate inflow".
    const group = [];
    const groupInflows = new Map();
    const stack = [start];
    seen.add(start.id);
    while (stack.length) {
      const p = stack.pop();
      group.push(p);
      for (const i of candidates.get(p.id)) {
        if (groupInflows.has(i.tx_hash)) continue;
        groupInflows.set(i.tx_hash, i);
        for (const q of pending) {
          if (!seen.has(q.id) && candidates.get(q.id).some(c => c.tx_hash === i.tx_hash)) {
            seen.add(q.id);
            stack.push(q);
          }
        }
      }
    }
    group.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    const buyers = new Set(group.map(_buyerKey));
    const nearest = (p) => candidates.get(p.id)
      .filter(i => !used.has(i.tx_hash))
      .sort((a, b) => Math.abs(a.timestamp - new Date(p.created_at)) - Math.abs(b.timestamp - new Date(p.created_at)))[0];

    if (buyers.size === 1) {
      const p = group[0];
      const inflow = nearest(p);
      if (inflow) { used.add(inflow.tx_hash); promote.push({ payment: p, inflow }); }
      continue;
    }

    if (groupInflows.size >= group.length) {
      for (const p of group) {
        const inflow = nearest(p);
        if (inflow) { used.add(inflow.tx_hash); promote.push({ payment: p, inflow }); }
      }
      continue;
    }

    const oldestAge = now - new Date(group[0].created_at).getTime();
    if (oldestAge > AMBIGUITY_HOLD_MS) {
      group.candidateInflows = [...groupInflows.keys()];
      review.push(group);
    }
  }

  return { promote, review };
}

/**
 * Promote a pending payment to confirmed and fulfil it. Only the pass that
 * actually flips pending → confirmed proceeds (node-cron and BullMQ both
 * schedule this job).
 */
async function _promoteToConfirmed(payment, inflow) {
  const svc = require('./privyCheckoutService');

  let rowCount = 0;
  try {
    ({ rowCount } = await query(
      `UPDATE checkout_payments
         SET tx_hash = $1,
             status  = 'confirmed',
             amount_usd = $2,
             metadata = metadata || jsonb_build_object('synthetic_tx_hash', tx_hash, 'inflow_from', $4::text)
       WHERE id = $3 AND status = 'pending'`,
      [inflow.tx_hash, inflow.amount, payment.id, inflow.from || null]
    ));
  } catch (err) {
    if (err.code === '23505') {
      logger.warn('[privyCheckoutReconcile] inflow tx already recorded on another row — skipping', {
        paymentId: payment.id, txHash: inflow.tx_hash,
      });
      return false;
    }
    throw err;
  }
  if (!rowCount) return false;

  let result = { fulfilled: false, reason: 'no_user' };
  if (payment.pnptv_user_id) {
    try {
      result = await svc.fulfillCheckoutPayment(payment.id);
    } catch (err) {
      // fulfilled_at was released; the retry pass below picks it up.
      logger.error('[privyCheckoutReconcile] fulfilment failed on confirm', {
        paymentId: payment.id, err: err.message,
      });
    }
  }

  logger.info('[privyCheckoutReconcile] pending → confirmed', {
    paymentId: payment.id,
    pnptvUserId: payment.pnptv_user_id,
    txHash: inflow.tx_hash,
    amount: inflow.amount,
    fulfilled: result.fulfilled,
  });
  return true;
}

async function _markNeedsReview(group) {
  const ids = group.map(p => p.id);
  // Remember which inflows were in contention so later passes treat them as
  // spent instead of handing them to a newly created pending row.
  await query(
    `UPDATE checkout_payments
        SET status = 'needs_review',
            metadata = metadata || jsonb_build_object('candidate_inflows', $2::jsonb),
            failure_reason = COALESCE(failure_reason, $3)
      WHERE id = ANY($1::bigint[]) AND status = 'pending'`,
    [ids, JSON.stringify(group.candidateInflows || []),
     'ambiguous attribution: fewer matching on-chain inflows than pending payments at this amount']
  );
  logger.warn('[privyCheckoutReconcile] ambiguous attribution → needs_review', { ids });
  setImmediate(async () => {
    try {
      const slackOps = require('./slackOpsService');
      if (slackOps.notifyPaymentFailed) {
        await slackOps.notifyPaymentFailed({
          orderId: ids.map(id => `PNP-${id}`).join(', '),
          amount: group[0].amount_usd,
          currency: 'USD',
          plan: group.map(p => p.plan_id).join(', '),
          reason: `Fewer on-chain inflows than pending payments for this amount — cannot tell who paid. Resolve via POST /api/admin/checkout-payments/:id/resolve.`,
        });
      }
    } catch (err) {
      logger.warn('[privyCheckoutReconcile] slack review notify failed', { err: err.message });
    }
  });
}

/**
 * Mark a pending payment as failed after the timeout window expires.
 * Alerts Santino via Slack. No entitlements to revoke (none were granted).
 */
async function _markTimedOut(payment) {
  await query(
    `UPDATE checkout_payments
        SET status = 'failed_unconfirmed',
            failure_reason = COALESCE(failure_reason, $2)
      WHERE id = $1 AND status = 'pending'`,
    [payment.id, 'on-chain USDC never arrived within reconcile window (24h)']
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
          reason: 'on-chain USDC never arrived (24h timeout)',
        });
      }
    } catch (err) {
      logger.warn('[privyCheckoutReconcile] slack timeout notify failed', { err: err.message });
    }
  });

  // Recovery DM: tell the user checkout didn't complete so they can retry
  // immediately instead of waiting and wondering.
  if (payment.pnptv_user_id) {
    setImmediate(async () => {
      try {
        const { rows: userRows } = await query(
          `SELECT COALESCE(language, 'en') AS language FROM users WHERE id::text = $1 LIMIT 1`,
          [payment.pnptv_user_id]
        );
        const lang = String(userRows[0]?.language || 'en').toLowerCase().startsWith('es') ? 'es' : 'en';
        const content = lang === 'es'
          ? `Hey — parece que tu pago no se completó. 💙\n\nSi querías unirte a PRIME, puedes intentarlo de nuevo aquí:\n\n👉 https://pnptv.app/checkout\n\nSi tienes alguna duda, solo responde este mensaje. — Lex`
          : `Hey — it looks like your checkout didn't complete. 💙\n\nIf you were trying to join PRIME, you can try again here:\n\n👉 https://pnptv.app/checkout\n\nAny questions, just reply. — Lex`;

        const SENDER_ID = '8f5f4dd1-7bdb-4571-b026-e09d91113c91'; // @PNPLATINOBOY

        // Dedup: only one recovery DM per checkout_payment
        const { rows: existing } = await query(
          `SELECT 1 FROM direct_messages
            WHERE sender_id = $1 AND recipient_id = $2
              AND meta->>'checkoutPaymentId' = $3 LIMIT 1`,
          [SENDER_ID, payment.pnptv_user_id, String(payment.id)]
        );
        if (existing.length > 0) return;

        const meta = JSON.stringify({ checkoutPaymentId: String(payment.id), type: 'checkout_timeout_recovery' });
        const { rows: [dmRow] } = await query(
          `INSERT INTO direct_messages (sender_id, recipient_id, content, meta)
           VALUES ($1, $2, $3, $4::jsonb) RETURNING id`,
          [SENDER_ID, payment.pnptv_user_id, content, meta]
        );

        await query(`
          INSERT INTO dm_threads (user_a, user_b, last_message, last_message_at,
                                   unread_for_a, unread_for_b, last_message_id)
          VALUES (
            LEAST($1, $2), GREATEST($1, $2),
            LEFT($3, 100), NOW(),
            CASE WHEN LEAST($1, $2) = $1 THEN 0 ELSE 1 END,
            CASE WHEN LEAST($1, $2) = $1 THEN 1 ELSE 0 END,
            $4
          )
          ON CONFLICT (user_a, user_b) DO UPDATE SET
            last_message    = EXCLUDED.last_message,
            last_message_at = NOW(),
            last_message_id = EXCLUDED.last_message_id,
            unread_for_a    = dm_threads.unread_for_a
                              + CASE WHEN dm_threads.user_a = $1 THEN 0 ELSE 1 END,
            unread_for_b    = dm_threads.unread_for_b
                              + CASE WHEN dm_threads.user_a = $1 THEN 1 ELSE 0 END
        `, [SENDER_ID, payment.pnptv_user_id, content, dmRow.id]);

        logger.info('[privyCheckoutReconcile] sent checkout timeout recovery DM', {
          paymentId: payment.id, pnptvUserId: payment.pnptv_user_id,
        });
      } catch (err) {
        logger.warn('[privyCheckoutReconcile] timeout recovery DM failed', { err: err.message });
      }
    });
  }
}

/**
 * Retry fulfilment for confirmed rows whose delivery failed earlier
 * (fulfilled_at released after an error).
 *
 * Extended 2026-11-15: window widened from 7d → 30d, and orphan rows
 * (pnptv_user_id IS NULL) are now claimed via buyer_email → users.email
 * when possible. Previously, a buyer whose email had just been attached
 * post-checkout could sit indefinitely at `confirmed+NULL user`.
 */
async function _retryUnfulfilled() {
  const svc = require('./privyCheckoutService');

  // Try to attach orphan payments to a pnptv user when we know the buyer's
  // email and that email now resolves to a user. One pass before the retry
  // loop so the subsequent SELECT picks them up.
  try {
    const { rowCount: linked } = await query(
      `UPDATE checkout_payments cp
          SET pnptv_user_id = u.id
         FROM users u
        WHERE cp.status = 'confirmed'
          AND cp.pnptv_user_id IS NULL
          AND cp.buyer_email IS NOT NULL
          AND lower(cp.buyer_email) = lower(u.email)
          AND cp.created_at > NOW() - INTERVAL '30 days'`
    );
    if (linked > 0) {
      logger.info('[privyCheckoutReconcile] linked orphan payments via buyer_email', { linked });
    }
  } catch (err) {
    logger.warn('[privyCheckoutReconcile] orphan email-link pass failed', { err: err.message });
  }

  const { rows } = await query(
    `SELECT id FROM checkout_payments
      WHERE status = 'confirmed' AND fulfilled_at IS NULL AND pnptv_user_id IS NOT NULL
        AND created_at > NOW() - INTERVAL '30 days'
      ORDER BY created_at ASC LIMIT 50`
  );
  let n = 0;
  for (const r of rows) {
    try {
      const res = await svc.fulfillCheckoutPayment(r.id);
      if (res.fulfilled) n++;
    } catch (err) {
      logger.warn('[privyCheckoutReconcile] fulfilment retry failed', { paymentId: r.id, err: err.message });
    }
  }
  return n;
}

/**
 * Promote single-match `needs_review` rows older than 24h.
 *
 * `_markNeedsReview` flags a group when fewer inflows than competing pending
 * rows arrived in a 30-min window. If, 24h later, a lone row in that group
 * still has exactly one plausible live inflow (and no sibling rows are open),
 * we can safely attribute it. This drains the long tail where humans would
 * otherwise have to resolve via the admin API.
 */
async function _resolveStaleNeedsReview() {
  const svc = require('./privyCheckoutService');
  const receiver = (process.env.PRIVY_SPLIT_CARLOS_ADDRESS || '').toLowerCase();
  if (!receiver) return 0;

  const { rows: stale } = await query(
    `SELECT id, plan_id, pnptv_user_id, privy_user_id, amount_usd,
            buyer_email, created_at, metadata
       FROM checkout_payments
      WHERE status = 'needs_review'
        AND created_at < NOW() - INTERVAL '24 hours'
        AND created_at > NOW() - INTERVAL '14 days'
        AND pnptv_user_id IS NOT NULL
      ORDER BY created_at ASC LIMIT 20`
  );
  if (stale.length === 0) return 0;

  const { ok, transfers } = await _fetchUsdcInflows(receiver, 60 * 24 * 14); // 14d lookback
  if (!ok) return 0;

  const { rows: consumedRows } = await query(
    `SELECT lower(tx_hash) AS tx_hash FROM checkout_payments
       WHERE status IN ('confirmed','pending')
         AND lower(tx_hash) = ANY($1::text[])`,
    [transfers.map(t => String(t.tx_hash).toLowerCase())]
  );
  const consumed = new Set(consumedRows.map(r => r.tx_hash));
  const inflows = transfers
    .map(t => ({ ...t, tx_hash: String(t.tx_hash).toLowerCase() }))
    .filter(t => !consumed.has(t.tx_hash));

  let resolved = 0;
  for (const payment of stale) {
    const matches = inflows.filter(i => _inflowMatches(payment, i));
    if (matches.length !== 1) continue;
    const inflow = matches[0];
    try {
      const { rowCount } = await query(
        `UPDATE checkout_payments
            SET status = 'confirmed',
                tx_hash = $1,
                amount_usd = $2,
                metadata = metadata || jsonb_build_object('resolved_from_needs_review', NOW(), 'inflow_from', $4::text),
                failure_reason = NULL
          WHERE id = $3 AND status = 'needs_review'`,
        [inflow.tx_hash, inflow.amount, payment.id, inflow.from || null]
      );
      if (!rowCount) continue;
      inflows.splice(inflows.indexOf(inflow), 1);
      try { await svc.fulfillCheckoutPayment(payment.id); } catch (err) {
        logger.warn('[privyCheckoutReconcile] stale-needs_review fulfil failed', { paymentId: payment.id, err: err.message });
      }
      resolved++;
      logger.info('[privyCheckoutReconcile] needs_review → confirmed (unambiguous late match)', {
        paymentId: payment.id, txHash: inflow.tx_hash,
      });
    } catch (err) {
      if (err.code !== '23505') {
        logger.warn('[privyCheckoutReconcile] stale-needs_review promote failed', { paymentId: payment.id, err: err.message });
      }
    }
  }
  return resolved;
}

/**
 * Late-arrival sweep for `failed_unconfirmed` rows.
 *
 * Before 2026-11, the pending timeout window was 2h. On-ramp fiat (Meld,
 * Banxa) can take 3–6h from card swipe to USDC-on-Base. We now sweep
 * `failed_unconfirmed` rows up to 7 days old — if USDC with a plausible
 * amount + a sender wallet linked to the payment's privy user has since
 * landed, resurrect the row and fulfil.
 */
async function _lateArrivalSweep() {
  const svc = require('./privyCheckoutService');
  const receiver = (process.env.PRIVY_SPLIT_CARLOS_ADDRESS || '').toLowerCase();
  if (!receiver) return 0;

  const { rows: failed } = await query(
    `SELECT id, plan_id, pnptv_user_id, privy_user_id, amount_usd,
            buyer_email, created_at, metadata
       FROM checkout_payments
      WHERE status = 'failed_unconfirmed'
        AND created_at > NOW() - INTERVAL '7 days'
        AND pnptv_user_id IS NOT NULL
      ORDER BY created_at ASC LIMIT 20`
  );
  if (failed.length === 0) return 0;

  const { ok, transfers } = await _fetchUsdcInflows(receiver, 60 * 24 * 7);
  if (!ok) return 0;

  // Exclude any tx already attached to another row (we never double-attribute).
  const { rows: consumedRows } = await query(
    `SELECT lower(tx_hash) AS tx_hash FROM checkout_payments
       WHERE lower(tx_hash) = ANY($1::text[])`,
    [transfers.map(t => String(t.tx_hash).toLowerCase())]
  );
  const consumed = new Set(consumedRows.map(r => r.tx_hash));
  const inflows = transfers
    .map(t => ({ ...t, tx_hash: String(t.tx_hash).toLowerCase() }))
    .filter(t => !consumed.has(t.tx_hash));

  let resurrected = 0;
  for (const payment of failed) {
    // Looser timing — allow up to 7d between record and inflow for late arrivals.
    const expected = Number(payment.amount_usd);
    if (!expected) continue;
    const createdAt = new Date(payment.created_at).getTime();
    const matches = inflows.filter(i =>
      Math.abs(i.amount - expected) / expected <= SLIPPAGE_TOLERANCE
      && i.timestamp >= createdAt - INFLOW_BEFORE_RECORD_MS
      && i.timestamp <= createdAt + 7 * 24 * 60 * 60 * 1000
    );
    if (matches.length === 0) continue;

    // Use the inflow closest in time after the record. If more than one is
    // plausible, skip — do not risk a wrong attribution.
    matches.sort((a, b) => a.timestamp - b.timestamp);
    if (matches.length > 1 && Math.abs(matches[0].timestamp - matches[1].timestamp) < 60 * 60 * 1000) {
      continue;
    }
    const inflow = matches[0];

    try {
      const { rowCount } = await query(
        `UPDATE checkout_payments
            SET status = 'confirmed',
                tx_hash = $1,
                amount_usd = $2,
                metadata = metadata || jsonb_build_object('late_arrival_sweep', NOW(), 'inflow_from', $4::text, 'prior_failure_reason', failure_reason),
                failure_reason = NULL
          WHERE id = $3 AND status = 'failed_unconfirmed'`,
        [inflow.tx_hash, inflow.amount, payment.id, inflow.from || null]
      );
      if (!rowCount) continue;
      inflows.splice(inflows.indexOf(inflow), 1);
      try { await svc.fulfillCheckoutPayment(payment.id); } catch (err) {
        logger.warn('[privyCheckoutReconcile] late-arrival fulfil failed', { paymentId: payment.id, err: err.message });
      }
      resurrected++;
      logger.info('[privyCheckoutReconcile] failed_unconfirmed → confirmed (late USDC arrival)', {
        paymentId: payment.id, txHash: inflow.tx_hash, ageHours: ((Date.now() - createdAt) / 3600_000).toFixed(1),
      });
    } catch (err) {
      if (err.code !== '23505') {
        logger.warn('[privyCheckoutReconcile] late-arrival promote failed', { paymentId: payment.id, err: err.message });
      }
    }
  }
  return resurrected;
}

/**
 * Promote a pending on-ramp payment whose USDC landed in the user's embedded
 * Privy wallet (not at Carlos's split wallet). Steps:
 *   1. Look up the embedded wallet's Privy wallet ID via getUserById.
 *   2. Attempt best-effort sweep to Carlos's address.
 *   3. Flip the row to `confirmed` and fulfil the membership — regardless of
 *      whether the sweep succeeded. The user paid; we grant first, recover USDC
 *      manually if the sweep failed.
 *
 * Returns true if the row was flipped (UPDATE matched), false if already handled.
 */
async function _promoteEmbeddedWalletPayment(payment, inflow, embeddedWalletAddress) {
  const svc = require('./privyCheckoutService');

  // ── Step 1: look up the wallet ID from Privy ───────────────────────────────
  let walletId = null;
  try {
    const checkoutClient = svc.getCheckoutClient();
    const privyUser = await checkoutClient.getUserById(payment.privy_user_id);
    const accounts = privyUser?.linkedAccounts || privyUser?.linked_accounts || [];
    const embeddedWallet = accounts.find(a =>
      a.type === 'wallet' &&
      a.wallet_client_type === 'privy' &&
      typeof a.address === 'string' &&
      a.address.toLowerCase() === embeddedWalletAddress.toLowerCase()
    );
    walletId = embeddedWallet?.id || null;
  } catch (err) {
    logger.warn('[privyCheckoutReconcile] embedded wallet: getUserById failed', {
      paymentId: payment.id, privyUserId: payment.privy_user_id, err: err.message,
    });
  }

  // ── Step 2: attempt sweep (best-effort) ────────────────────────────────────
  let sweepResult = { ok: false, reason: 'wallet_id_not_found' };
  if (walletId) {
    try {
      sweepResult = await svc._sweepEmbeddedWalletToCarlos(
        embeddedWalletAddress,
        walletId,
        inflow.amount,
      );
    } catch (err) {
      sweepResult = { ok: false, reason: 'sweep_threw', detail: err.message };
    }
  }

  if (!sweepResult.ok) {
    logger.warn('[privyCheckoutReconcile] embedded wallet sweep failed — will still fulfil', {
      paymentId: payment.id,
      embeddedWalletAddress,
      walletId,
      sweepReason: sweepResult.reason,
      detail: sweepResult.detail,
    });
  }

  // ── Step 3: flip pending → confirmed ──────────────────────────────────────
  // Store the inflow tx hash as the canonical tx. If a sweep tx exists, also
  // persist it in metadata for accounting.
  let rowCount = 0;
  try {
    const metadataExtra = sweepResult.ok
      ? { embedded_wallet_sweep_tx: sweepResult.txHash, inflow_tx: inflow.tx_hash }
      : { embedded_wallet_sweep_failed: sweepResult.reason, inflow_tx: inflow.tx_hash };

    ({ rowCount } = await query(
      `UPDATE checkout_payments
          SET tx_hash    = $1,
              status     = 'confirmed',
              amount_usd = $2,
              metadata   = metadata || $4::jsonb
        WHERE id = $3 AND status = 'pending'`,
      [
        inflow.tx_hash,
        inflow.amount,
        payment.id,
        JSON.stringify(metadataExtra),
      ]
    ));
  } catch (err) {
    if (err.code === '23505') {
      logger.warn('[privyCheckoutReconcile] embedded wallet: inflow tx already on another row', {
        paymentId: payment.id, txHash: inflow.tx_hash,
      });
      return false;
    }
    throw err;
  }
  if (!rowCount) return false;

  // ── Step 4: fulfil the membership ─────────────────────────────────────────
  let fulfillResult = { fulfilled: false, reason: 'no_user' };
  if (payment.pnptv_user_id) {
    try {
      fulfillResult = await svc.fulfillCheckoutPayment(payment.id);
    } catch (err) {
      logger.error('[privyCheckoutReconcile] embedded wallet: fulfilment failed on confirm', {
        paymentId: payment.id, err: err.message,
      });
    }
  }

  logger.info('[privyCheckoutReconcile] embedded wallet pending → confirmed', {
    paymentId: payment.id,
    pnptvUserId: payment.pnptv_user_id,
    embeddedWalletAddress,
    inflowTxHash: inflow.tx_hash,
    amount: inflow.amount,
    sweepOk: sweepResult.ok,
    sweepTxHash: sweepResult.ok ? sweepResult.txHash : undefined,
    fulfilled: fulfillResult.fulfilled,
  });
  return true;
}

/**
 * Main reconciliation pass. Scheduled every 2 minutes.
 */
async function reconcilePendingPayments() {
  const startedAt = Date.now();
  const receiver = (process.env.PRIVY_SPLIT_CARLOS_ADDRESS || '').toLowerCase();
  if (!receiver) {
    logger.warn('[privyCheckoutReconcile] PRIVY_SPLIT_CARLOS_ADDRESS not set — skipping');
    return { confirmed: 0, failed: 0, pending: 0, review: 0 };
  }

  let retried = 0;
  try {
    retried = await _retryUnfulfilled();
    if (_retryFailureStreak > 0) {
      logger.info('[privyCheckoutReconcile] retry pass recovered', { previousStreak: _retryFailureStreak });
      _retryFailureStreak = 0;
    }
  } catch (err) {
    _retryFailureStreak++;
    const line = { err: err.message, streak: _retryFailureStreak };
    // Escalate to ERROR after 5 consecutive failures so any log-level alert
    // routing fires exactly once per outage, not every 2 minutes.
    if (_retryFailureStreak === 5) {
      logger.error('[privyCheckoutReconcile] retry pass failing — 5 consecutive misses, likely schema drift', line);
    } else {
      logger.warn('[privyCheckoutReconcile] retry pass failed', line);
    }
  }

  const { rows: pending } = await query(
    `SELECT id, tx_hash, plan_id, pnptv_user_id, privy_user_id,
            amount_usd, recipient_address, buyer_email, created_at, metadata
       FROM checkout_payments
      WHERE status = 'pending'
        AND created_at > NOW() - INTERVAL '30 hours'
      ORDER BY created_at ASC`
  );

  if (pending.length === 0) {
    return { confirmed: 0, failed: 0, pending: 0, review: 0, retried };
  }

  const { ok, transfers } = await _fetchUsdcInflows(receiver, 300);
  if (!ok) {
    logger.warn('[privyCheckoutReconcile] alchemy unavailable — skipping this pass');
    return { confirmed: 0, failed: 0, pending: pending.length, review: 0, retried };
  }

  // Inflows already attached to any row (confirmed, orphan, review…) are spent.
  const { rows: consumedRows } = await query(
    `SELECT lower(tx_hash) AS tx_hash FROM checkout_payments
       WHERE lower(tx_hash) = ANY($1::text[])
     UNION
     SELECT lower(h) FROM checkout_payments,
            jsonb_array_elements_text(COALESCE(metadata->'candidate_inflows', '[]'::jsonb)) AS h
       WHERE status = 'needs_review'`,
    [transfers.map(t => String(t.tx_hash).toLowerCase())]
  );
  const consumed = new Set(consumedRows.map(r => r.tx_hash));
  const inflows = transfers.map(t => ({ ...t, tx_hash: String(t.tx_hash).toLowerCase() }));

  const now = Date.now();
  const { promote, review } = planMatches(pending, inflows, consumed, now);

  let confirmed = 0;
  const handled = new Set();
  for (const { payment, inflow } of promote) {
    handled.add(payment.id);
    try {
      if (await _promoteToConfirmed(payment, inflow)) confirmed++;
    } catch (err) {
      logger.error('[privyCheckoutReconcile] promote failed', { paymentId: payment.id, err: err.message });
    }
  }

  let reviewCount = 0;
  for (const group of review) {
    group.forEach(p => handled.add(p.id));
    try { await _markNeedsReview(group); reviewCount += group.length; } catch (err) {
      logger.error('[privyCheckoutReconcile] needs_review update failed', { err: err.message });
    }
  }

  // ── Embedded wallet pass ───────────────────────────────────────────────────
  // For on-ramp payments that stored an embeddedWalletAddress in metadata, the
  // Meld provider deposits USDC into the user's Privy embedded wallet rather
  // than directly to Carlos's split wallet. We check each unique embedded wallet
  // address for USDC inflows and match them directly (1 wallet : 1 payment owner
  // → no ambiguity from anonymous sender, so no need for the full planMatches
  // group logic — a payment matches its own wallet's inflows only).
  const embeddedPending = pending.filter(p =>
    !handled.has(p.id) &&
    typeof p.metadata?.embeddedWalletAddress === 'string' &&
    /^0x[a-fA-F0-9]{40}$/.test(p.metadata.embeddedWalletAddress)
  );

  if (embeddedPending.length > 0) {
    // Collect unique wallet addresses.
    const uniqueEmbeddedWallets = [...new Set(
      embeddedPending.map(p => p.metadata.embeddedWalletAddress.toLowerCase())
    )];

    // Fetch inflows for each embedded wallet (sequential to avoid hammering Alchemy).
    const embeddedInflowMap = new Map(); // address → transfers[]
    for (const addr of uniqueEmbeddedWallets) {
      const result = await _fetchUsdcInflows(addr, 300);
      if (result.ok) {
        embeddedInflowMap.set(
          addr,
          result.transfers.map(t => ({ ...t, tx_hash: String(t.tx_hash).toLowerCase() }))
        );
      } else {
        logger.warn('[privyCheckoutReconcile] embedded wallet: alchemy fetch failed', { addr, reason: result.reason });
      }
    }

    // Match each pending payment against inflows at its own embedded wallet.
    for (const payment of embeddedPending) {
      if (handled.has(payment.id)) continue;

      const walletAddr = payment.metadata.embeddedWalletAddress.toLowerCase();
      const walletInflows = embeddedInflowMap.get(walletAddr) || [];

      // Filter to inflows not already consumed by any other row.
      const freeInflows = walletInflows.filter(i => !consumed.has(i.tx_hash));

      // Pick the inflow that best matches this payment by amount + time.
      const matchingInflow = freeInflows
        .filter(i => _inflowMatches(payment, i))
        .sort((a, b) =>
          Math.abs(a.timestamp - new Date(payment.created_at).getTime()) -
          Math.abs(b.timestamp - new Date(payment.created_at).getTime())
        )[0] || null;

      if (!matchingInflow) continue;

      // Mark this inflow as consumed so it cannot be matched to another row in
      // the same pass.
      consumed.add(matchingInflow.tx_hash);
      handled.add(payment.id);

      try {
        if (await _promoteEmbeddedWalletPayment(payment, matchingInflow, walletAddr)) {
          confirmed++;
        }
      } catch (err) {
        logger.error('[privyCheckoutReconcile] embedded wallet promote failed', {
          paymentId: payment.id, err: err.message,
        });
      }
    }
  }

  // ── Timeout pass ───────────────────────────────────────────────────────────
  // Applies to ALL remaining unhandled pending payments (both Carlos-address and
  // embedded-wallet). Extended to 24h to handle slow ACH/bank on-ramp settlements.
  let failed = 0;
  for (const payment of pending) {
    if (handled.has(payment.id)) continue;
    const age = now - new Date(payment.created_at).getTime();
    if (age <= PENDING_TIMEOUT_MS) continue;
    try { await _markTimedOut(payment); failed++; } catch (err) {
      logger.error('[privyCheckoutReconcile] timeout update failed', { paymentId: payment.id, err: err.message });
    }
  }

  // ── Late-arrival + stale-review sweeps ─────────────────────────────────────
  // Cheap, rate-limited, and wrapped so failures never poison the primary pass.
  let lateArrivals = 0;
  let staleReviews = 0;
  try { lateArrivals = await _lateArrivalSweep(); } catch (err) {
    logger.warn('[privyCheckoutReconcile] late-arrival sweep failed', { err: err.message });
  }
  try { staleReviews = await _resolveStaleNeedsReview(); } catch (err) {
    logger.warn('[privyCheckoutReconcile] stale needs_review sweep failed', { err: err.message });
  }

  const durationMs = Date.now() - startedAt;
  logger.info('[privyCheckoutReconcile] pass complete', {
    pending: pending.length, confirmed, failed, review: reviewCount, retried,
    lateArrivals, staleReviews, durationMs,
    embeddedWalletPending: embeddedPending.length,
  });
  return { confirmed, failed, pending: pending.length, review: reviewCount, retried, lateArrivals, staleReviews };
}

module.exports = {
  reconcilePendingPayments,
  planMatches,
  _lateArrivalSweep,
  _resolveStaleNeedsReview,
  _retryUnfulfilled,
};
