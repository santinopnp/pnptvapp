'use strict';

/**
 * donationService.js
 *
 * Handles donation verification, badge award, and feed shoutout.
 *
 * Two verification modes (mirrors privyCheckoutService pattern):
 *   • On-chain (txHash provided): verify Base USDC transfer via Alchemy RPC,
 *     confirm recipient === recipientAddress, confirm amount within 2% slippage.
 *   • On-ramp (no txHash): trust Privy completion signal; deduplicate on
 *     (privy_user_id) within a 5-minute idempotency window.
 */

const logger = require('../utils/logger');
const { query } = require('../config/postgres');
const gamificationService = require('./gamificationService');
const communityPostService = require('./communityPostService');

const PNPTV_POSTER_ID = '8552451957';
const USDC_ADDRESS_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'; // lowercase
const USDC_DECIMALS = 6;
const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const SLIPPAGE_TOLERANCE = 0.02;
const ONRAMP_IDEMPOTENCY_MINUTES = 5;

/**
 * Fetch the USDC Transfer log from a Base transaction and return the
 * recipient + amount, or an error reason.
 * Replicates _fetchUsdcTransfer from privyCheckoutService.
 *
 * @param {string} txHash
 * @returns {Promise<{ok:true, recipient:string, amount:number} | {ok:false, reason:string}>}
 */
async function _fetchUsdcTransfer(txHash) {
  const apiKey = process.env.ALCHEMY_API_KEY;
  if (!apiKey) return { ok: false, reason: 'alchemy_not_configured' };

  const url = `https://base-mainnet.g.alchemy.com/v2/${apiKey}`;

  let receipt;
  try {
    const rpcRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_getTransactionReceipt',
        params: [txHash],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const j = await rpcRes.json();
    receipt = j.result;
  } catch (err) {
    logger.warn('[donationService] alchemy rpc failed', { err: err.message, txHash });
    return { ok: false, reason: 'rpc_failed' };
  }

  if (!receipt) return { ok: false, reason: 'tx_not_found_or_unconfirmed' };
  if (receipt.status !== '0x1') return { ok: false, reason: 'tx_reverted' };

  const transferLog = (receipt.logs || []).find(
    (l) =>
      String(l.address).toLowerCase() === USDC_ADDRESS_BASE &&
      l.topics?.[0]?.toLowerCase() === ERC20_TRANSFER_TOPIC &&
      l.topics?.length >= 3
  );

  if (!transferLog) return { ok: false, reason: 'no_usdc_transfer_log' };

  const rawAmount = BigInt(transferLog.data);
  const amount = Number(rawAmount) / Math.pow(10, USDC_DECIMALS);

  // topics[1] = from (padded 32 bytes), topics[2] = to (padded 32 bytes)
  const recipient =
    '0x' +
    String(transferLog.topics[2]).toLowerCase().replace(/^0x/, '').slice(-40);

  return { ok: true, recipient, amount };
}

/**
 * Verify a donation payment and record it in the donations table.
 *
 * On-chain mode: verifies the Base USDC transfer matches recipientAddress +
 * amount (within 2% slippage), then upserts a confirmed donations row.
 *
 * On-ramp mode: trusts Privy completion; checks for a confirmed donations row
 * with the same privy_user_id within a 5-minute window to prevent double-grants.
 *
 * @param {object} opts
 * @param {string} [opts.txHash]         — 0x-prefixed 66-char tx hash (on-chain mode)
 * @param {number} opts.amount           — requested amount in USD
 * @param {string} opts.privyUserId      — did:privy:xxx from the checkout/donate app
 * @param {string|null} opts.pnptvUserId — users.id of the authenticated pnptv user
 * @param {string} opts.recipientAddress — expected USDC recipient address (PRIVY_SPLIT_CARLOS_ADDRESS)
 * @returns {Promise<{ok:true, donationId:number, alreadyConfirmed?:boolean} | {ok:false, reason:string}>}
 */
async function verifyDonation({ txHash, amount, privyUserId, pnptvUserId, recipientAddress }) {
  const isOnramp = !txHash;

  if (!isOnramp) {
    if (typeof txHash !== 'string' || !/^0x[a-fA-F0-9]{64}$/.test(txHash)) {
      return { ok: false, reason: 'invalid_tx_hash' };
    }
  }

  if (!privyUserId || typeof privyUserId !== 'string') {
    return { ok: false, reason: 'invalid_privy_user_id' };
  }

  if (!recipientAddress || typeof recipientAddress !== 'string') {
    return { ok: false, reason: 'recipient_address_not_configured' };
  }

  const expectedAmountUsd = Number(amount);
  if (!expectedAmountUsd || expectedAmountUsd <= 0) {
    return { ok: false, reason: 'invalid_amount' };
  }

  if (!isOnramp) {
    // ── On-chain mode ──────────────────────────────────────────────────────
    // Idempotency: if this tx_hash is already confirmed, return early.
    const { rows: existing } = await query(
      `SELECT id FROM donations WHERE tx_hash = $1 LIMIT 1`,
      [txHash]
    );
    if (existing.length > 0) {
      logger.info('[donationService] tx already processed — idempotent ok', {
        txHash,
        donationId: existing[0].id,
      });
      return { ok: true, donationId: existing[0].id, alreadyConfirmed: true };
    }

    const txResult = await _fetchUsdcTransfer(txHash);
    if (!txResult.ok) {
      logger.warn('[donationService] on-chain verification failed', {
        txHash,
        reason: txResult.reason,
      });
      return { ok: false, reason: txResult.reason };
    }

    const { recipient, amount: receivedUsd } = txResult;

    if (recipient.toLowerCase() !== recipientAddress.toLowerCase()) {
      logger.error('[donationService] SECURITY: tx recipient mismatch', {
        txHash,
        recipient,
        expected: recipientAddress.toLowerCase(),
      });
      return { ok: false, reason: 'recipient_mismatch' };
    }

    const delta = Math.abs(receivedUsd - expectedAmountUsd) / expectedAmountUsd;
    if (delta > SLIPPAGE_TOLERANCE) {
      logger.error('[donationService] amount mismatch', {
        txHash,
        expectedAmountUsd,
        receivedUsd,
        delta,
      });
      return {
        ok: false,
        reason: 'amount_mismatch',
        expected: expectedAmountUsd,
        received: receivedUsd,
      };
    }

    // Record the confirmed donation.
    let donationId;
    try {
      const { rows } = await query(
        `INSERT INTO donations (user_id, amount_usd, tx_hash, privy_user_id, status)
         VALUES ($1, $2, $3, $4, 'confirmed')
         RETURNING id`,
        [
          pnptvUserId ? String(pnptvUserId) : null,
          receivedUsd,
          txHash,
          String(privyUserId),
        ]
      );
      donationId = rows[0].id;
    } catch (err) {
      if (err.code === '23505') {
        // Race condition — another request inserted same tx_hash concurrently.
        const { rows: raceRows } = await query(
          `SELECT id FROM donations WHERE tx_hash = $1 LIMIT 1`,
          [txHash]
        );
        logger.info('[donationService] insert race on tx_hash — idempotent ok', { txHash });
        return { ok: true, donationId: raceRows[0]?.id || 0, alreadyConfirmed: true };
      }
      throw err;
    }

    logger.info('[donationService] on-chain donation confirmed', {
      txHash,
      donationId,
      pnptvUserId,
      privyUserId,
      amountUsd: receivedUsd,
    });

    return { ok: true, donationId };
  } else {
    // ── On-ramp mode ───────────────────────────────────────────────────────
    // Idempotency: deduplicate on privy_user_id within a 5-minute window.
    const { rows: existing } = await query(
      `SELECT id FROM donations
         WHERE privy_user_id = $1
           AND status = 'confirmed'
           AND created_at > NOW() - INTERVAL '${ONRAMP_IDEMPOTENCY_MINUTES} minutes'
         ORDER BY created_at DESC LIMIT 1`,
      [String(privyUserId)]
    );
    if (existing.length > 0) {
      logger.info('[donationService] onramp duplicate within window — idempotent ok', {
        privyUserId,
        donationId: existing[0].id,
      });
      return { ok: true, donationId: existing[0].id, alreadyConfirmed: true };
    }

    // Trust Privy completion: record at the requested amount.
    const crypto = require('crypto');
    const syntheticHash =
      '0x' +
      crypto
        .createHash('sha256')
        .update(
          `donation:onramp:${privyUserId}:${expectedAmountUsd}:${Date.now()}:${crypto.randomBytes(8).toString('hex')}`
        )
        .digest('hex');

    let donationId;
    try {
      const { rows } = await query(
        `INSERT INTO donations (user_id, amount_usd, tx_hash, privy_user_id, status)
         VALUES ($1, $2, $3, $4, 'confirmed')
         RETURNING id`,
        [
          pnptvUserId ? String(pnptvUserId) : null,
          expectedAmountUsd,
          syntheticHash,
          String(privyUserId),
        ]
      );
      donationId = rows[0].id;
    } catch (err) {
      if (err.code === '23505') {
        logger.info('[donationService] onramp insert race — idempotent ok', { privyUserId });
        const { rows: raceRows } = await query(
          `SELECT id FROM donations WHERE tx_hash = $1 LIMIT 1`,
          [syntheticHash]
        );
        return { ok: true, donationId: raceRows[0]?.id || 0, alreadyConfirmed: true };
      }
      throw err;
    }

    logger.info('[donationService] onramp donation confirmed', {
      donationId,
      pnptvUserId,
      privyUserId,
      amountUsd: expectedAmountUsd,
    });

    return { ok: true, donationId };
  }
}

/**
 * Award the 'donor' badge to a user.
 * Non-fatal — swallows errors and logs a warning on failure.
 *
 * @param {string} userId — users.id
 */
async function awardDonorBadge(userId) {
  try {
    await gamificationService.awardBadge(userId, 'donor', 'SYSTEM', 'Donated to Main Stage');
  } catch (err) {
    logger.warn('[donationService] awardDonorBadge failed (non-fatal)', {
      userId,
      err: err.message,
    });
  }
}

/**
 * Post a community shoutout for the donation.
 * Non-fatal — swallows errors and logs a warning on failure.
 *
 * @param {string} userId    — users.id
 * @param {number} amountUsd — donation amount in USD
 */
async function postShoutout(userId, amountUsd) {
  try {
    const { rows } = await query('SELECT username FROM users WHERE id = $1 LIMIT 1', [
      String(userId),
    ]);
    const username = rows[0]?.username || 'someone';

    await communityPostService.createCommunityPost({
      adminId: PNPTV_POSTER_ID,
      adminUsername: 'pnptv',
      title: 'Main Stage Supporter 🎗️',
      messageEn: `🙌 @${username} just donated $${amountUsd} to the Main Stage! Thank you for supporting PNPtv! 🖤`,
      messageEs: `🙌 @${username} acaba de donar $${amountUsd} al Main Stage. ¡Gracias por apoyar PNPtv! 🖤`,
      templateType: 'announcement',
      targetAllGroups: true,
      status: 'sent',
    });
  } catch (err) {
    logger.warn('[donationService] postShoutout failed (non-fatal)', {
      userId,
      amountUsd,
      err: err.message,
    });
  }
}

module.exports = { verifyDonation, awardDonorBadge, postShoutout };
