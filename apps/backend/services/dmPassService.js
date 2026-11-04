'use strict';

const { query } = require('../config/postgres');
const logger = require('../utils/logger');

const SANTINO_USER_ID = '8599671840';
const EVERYONE_QUOTA = 500;
const RUSH_PER_MESSAGE = 6;
const PASS_DURATION_DAYS = 30;

const PASS_SKUS = Object.freeze({
  dm_santino: Object.freeze({
    id: 'dm_santino',
    tier: 'santino',
    usd: 20,
    days: PASS_DURATION_DAYS,
    label: 'DM Santino',
    description: `DM @SantinoFurioso — ${PASS_DURATION_DAYS} days, unlimited messages`,
  }),
  dm_everyone: Object.freeze({
    id: 'dm_everyone',
    tier: 'everyone',
    usd: 150,
    days: PASS_DURATION_DAYS,
    quota: EVERYONE_QUOTA,
    rushPerMessage: RUSH_PER_MESSAGE,
    label: 'DM Everyone',
    description: `DM anyone — ${EVERYONE_QUOTA} messages / ${PASS_DURATION_DAYS} days, then ${RUSH_PER_MESSAGE} Ru$h per message`,
  }),
});

function getPassSkuById(id) {
  return PASS_SKUS[id] || null;
}

function listPassSkus() {
  return Object.values(PASS_SKUS);
}

async function getActivePasses(userId) {
  const { rows } = await query(
    `SELECT id, tier, expires_at, quota_remaining
       FROM dm_passes
      WHERE user_id = $1 AND expires_at > NOW()
      ORDER BY
        CASE tier WHEN 'everyone' THEN 1 WHEN 'santino' THEN 2 ELSE 3 END,
        expires_at DESC`,
    [String(userId)]
  );
  return rows;
}

async function hasAnyActivePass(userId) {
  const { rows } = await query(
    `SELECT 1 FROM dm_passes WHERE user_id = $1 AND expires_at > NOW() LIMIT 1`,
    [String(userId)]
  );
  return rows.length > 0;
}

/**
 * Evaluate whether `senderId` is allowed to DM `recipientId` right now.
 * Returns an object describing the outcome and what to commit after the
 * message is inserted (consume quota, debit Ru$h, or nothing).
 *
 *   { allowed: true, action: 'none' | 'consume_quota' | 'debit_rush', passId?, rushCost? }
 *   { allowed: false, code, message, requiredTier, topupNeeded? }
 */
async function evaluateSend(senderId, recipientId) {
  const recipientIsSantino = String(recipientId) === SANTINO_USER_ID;

  const passes = await getActivePasses(senderId);
  const everyonePass = passes.find((p) => p.tier === 'everyone');
  const santinoPass = passes.find((p) => p.tier === 'santino');

  if (recipientIsSantino) {
    if (santinoPass) {
      return { allowed: true, action: 'none', passId: santinoPass.id };
    }
    if (everyonePass && Number(everyonePass.quota_remaining) > 0) {
      return { allowed: true, action: 'consume_quota', passId: everyonePass.id };
    }
    if (everyonePass) {
      return { allowed: true, action: 'debit_rush', passId: everyonePass.id, rushCost: RUSH_PER_MESSAGE };
    }
    return {
      allowed: false,
      code: 'DM_PASS_REQUIRED',
      requiredTier: 'santino',
      message: `Unlock DMs with Santino — $${PASS_SKUS.dm_santino.usd} for ${PASS_DURATION_DAYS} days.`,
    };
  }

  // Recipient is not Santino: needs 'everyone' pass OR both-paid bypass.
  if (everyonePass) {
    if (Number(everyonePass.quota_remaining) > 0) {
      return { allowed: true, action: 'consume_quota', passId: everyonePass.id };
    }
    return { allowed: true, action: 'debit_rush', passId: everyonePass.id, rushCost: RUSH_PER_MESSAGE };
  }

  // No 'everyone' pass. Check the "both-paid" free-pass: if the recipient holds
  // ANY active pass AND this sender holds ANY active pass, allow at no cost.
  if (santinoPass) {
    const recipientHasPass = await hasAnyActivePass(recipientId);
    if (recipientHasPass) {
      return { allowed: true, action: 'none', passId: santinoPass.id, reciprocal: true };
    }
  }

  return {
    allowed: false,
    code: 'DM_PASS_REQUIRED',
    requiredTier: 'everyone',
    message: `Unlock DMs with anyone — $${PASS_SKUS.dm_everyone.usd} for ${EVERYONE_QUOTA} messages / ${PASS_DURATION_DAYS} days.`,
  };
}

async function consumeQuota(passId) {
  const { rows } = await query(
    `UPDATE dm_passes
        SET quota_remaining = GREATEST(quota_remaining - 1, 0)
      WHERE id = $1 AND quota_remaining IS NOT NULL
    RETURNING quota_remaining`,
    [passId]
  );
  return rows[0]?.quota_remaining ?? null;
}

async function debitRushForMessage(userId, passId) {
  const tokenLedgerService = require('./tokenLedgerService');
  await tokenLedgerService.debit({
    userId: String(userId),
    amount: RUSH_PER_MESSAGE,
    reason: 'dm_send',
    sourceType: 'dm_pass_topup',
    sourceId: `dm_pass:${passId}`,
    actorId: 'user',
    metadata: { passId, rushPerMessage: RUSH_PER_MESSAGE },
  });
}

/**
 * Commit the gate's chosen action after a message insert succeeded.
 * Swallows errors — a failed debit after a successful insert should NOT roll
 * back the message. The ledger + pass tables are the source of truth and the
 * reconciler can backfill from message-count if drift is ever detected.
 */
async function commitSend(senderId, gate) {
  if (!gate || !gate.allowed) return;
  try {
    if (gate.action === 'consume_quota') {
      await consumeQuota(gate.passId);
    } else if (gate.action === 'debit_rush') {
      await debitRushForMessage(senderId, gate.passId);
    }
  } catch (err) {
    logger.warn('[dmPassService] commitSend failed (non-fatal)', {
      senderId, passId: gate.passId, action: gate.action, err: err.message, code: err.code,
    });
  }
}

/**
 * Grant a DM pass to a user — called from the checkout fulfillment path.
 * Idempotent on (user_id, source_payment_id).
 */
async function grantPass({ userId, tier, sourcePaymentId, metadata = {} }) {
  if (tier !== 'santino' && tier !== 'everyone') {
    throw new Error(`dmPassService.grantPass: invalid tier "${tier}"`);
  }
  const quota = tier === 'everyone' ? EVERYONE_QUOTA : null;

  if (sourcePaymentId) {
    const { rows: existing } = await query(
      `SELECT id FROM dm_passes WHERE source_payment_id = $1 LIMIT 1`,
      [sourcePaymentId]
    );
    if (existing.length) {
      return { alreadyGranted: true, passId: existing[0].id };
    }
  }

  const { rows } = await query(
    `INSERT INTO dm_passes
       (user_id, tier, expires_at, quota_remaining, source_payment_id, metadata)
     VALUES ($1, $2, NOW() + ($3::int * INTERVAL '1 day'), $4, $5, $6::jsonb)
     RETURNING id, expires_at, quota_remaining`,
    [String(userId), tier, PASS_DURATION_DAYS, quota, sourcePaymentId || null, JSON.stringify(metadata)]
  );
  return { alreadyGranted: false, passId: rows[0].id, expiresAt: rows[0].expires_at, quotaRemaining: rows[0].quota_remaining };
}

module.exports = {
  SANTINO_USER_ID,
  EVERYONE_QUOTA,
  RUSH_PER_MESSAGE,
  PASS_DURATION_DAYS,
  PASS_SKUS,
  getPassSkuById,
  listPassSkus,
  getActivePasses,
  evaluateSend,
  consumeQuota,
  debitRushForMessage,
  commitSend,
  grantPass,
};
