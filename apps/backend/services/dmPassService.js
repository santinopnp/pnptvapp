'use strict';

/**
 * DM Pricing Service — Ru$h-per-message model (2026-11-04 pivot).
 *
 *   • DMs to @SantinoFurioso          → 60 Ru$h ($10) per message, debited from sender.
 *   • DMs to anyone else (fan↔fan)    → free.
 *   • Admins / super-god              → always free to send.
 *
 * The earlier two-tier pass model (dm_santino / dm_everyone SKUs with quotas)
 * is retired as of this commit. The `dm_passes` DB table is kept (empty) so a
 * future revival doesn't need a schema change, but no code path reads or
 * writes to it anymore.
 */

const logger = require('../utils/logger');

const SANTINO_USER_ID = '8599671840';
const RUSH_TO_DM_SANTINO = 60;

// Free-DM promo: 2026-11-06 → 2026-11-13 23:59:59 UTC — all DMs free for one week
const PROMO_FREE_DM_UNTIL = new Date('2026-11-13T23:59:59Z').getTime();

/**
 * Evaluate whether `senderId` is allowed to DM `recipientId` right now.
 * Returns the gate decision used by dmService.sendMessage:
 *
 *   { allowed: true, action: 'none' }                       — fan↔fan, free
 *   { allowed: true, action: 'debit_rush', rushCost: N }    — paid DM to Santino
 *   { allowed: false, code, message, rushCost, rushBalance? } — insufficient Ru$h
 */
async function evaluateSend(senderId, recipientId) {
  const toSantino = String(recipientId) === SANTINO_USER_ID;
  if (!toSantino) {
    return { allowed: true, action: 'none' };
  }
  if (Date.now() < PROMO_FREE_DM_UNTIL) {
    return { allowed: true, action: 'none' };
  }
  return { allowed: true, action: 'debit_rush', rushCost: RUSH_TO_DM_SANTINO };
}

/**
 * Debit the Ru$h cost of a message from the sender's wallet.
 * Called from dmService.sendMessage after the message insert succeeds.
 */
async function debitRushForMessage(senderId, rushCost) {
  if (!rushCost || rushCost <= 0) return;
  const tokenLedgerService = require('./tokenLedgerService');
  await tokenLedgerService.debit({
    userId: String(senderId),
    amount: rushCost,
    reason: 'dm_send',
    sourceType: 'dm_message',
    sourceId: `dm:to_santino`,
    actorId: 'user',
    metadata: { rushCost, recipient: SANTINO_USER_ID },
  });
}

/**
 * Commit the gate's chosen action after a message insert succeeded.
 * Swallows errors — a failed debit after a successful insert should NOT
 * roll back the message. Drift is rare and easily reconciled.
 *
 * NOTE: dmService.sendMessage now performs the debit inside the same DB
 * transaction as the message insert, so this function is a safety fallback
 * for any external caller that still uses the old call pattern. If the
 * debit fails here it means drift occurred — a Slack alert fires so ops
 * can reconcile manually.
 */
async function commitSend(senderId, gate) {
  if (!gate || !gate.allowed) return;
  try {
    if (gate.action === 'debit_rush') {
      await debitRushForMessage(senderId, gate.rushCost);
    }
  } catch (err) {
    logger.warn('[dmPricing] commitSend failed (non-fatal) — drift detected', {
      senderId, action: gate.action, rushCost: gate.rushCost, err: err.message, code: err.code,
    });
    // Alert ops so the drift can be reconciled manually
    try {
      const slackOps = require('./slackOpsService');
      await slackOps.notifyUnhandledError({
        route: 'dmPassService.commitSend',
        method: 'INTERNAL',
        errorMessage: `Rush debit drift: DM sent free. sender=${senderId} cost=${gate.rushCost} err=${err.message}`,
        message: `Rush debit drift: DM sent free. sender=${senderId} cost=${gate.rushCost} err=${err.message}`,
        userId: String(senderId),
      });
    } catch (_) { /* non-fatal — Slack alert failure must never surface to caller */ }
  }
}

module.exports = {
  SANTINO_USER_ID,
  RUSH_TO_DM_SANTINO,
  evaluateSend,
  commitSend,
  debitRushForMessage,
};
