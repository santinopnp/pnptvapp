'use strict';

/**
 * collaborativeChannelService.js
 *
 * Business logic for collaborative channels — channels that aggregate content
 * from multiple consenting creators and distribute subscription revenue across
 * qualified contributors according to a custom split config stored in
 * channel_revenue_splits.
 *
 * The canonical collaborative channel is "Exposed Spun Pigs" (slug:
 * exposed-spun-pigs), but this service is channel-agnostic: it keys off the
 * channel_revenue_splits row, so any channel can opt in.
 *
 * Revenue flow (triggered from paymentService + walletCheckoutService):
 *   grossPayment → carlos_share (direct creator_earnings to SantinoFurioso)
 *               → platform_share (retained, no creator_earnings row)
 *               → per_creator_shares (creator_earnings for each qualifying
 *                 contributor — equal split, rounds to 2dp, largest remainder
 *                 to first qualified creator in console order)
 *
 * Qualification rule: contributor.video_count >= split_config.min_videos_to_qualify
 *   Single-video contributors remain in the channel and earn $0 until they
 *   upload a second video and cross the threshold.
 */

const { query, getClient } = require('../config/postgres');
const logger = require('../utils/logger');

// ── Constants ─────────────────────────────────────────────────────────────────

const CARLOS_USER_ID = '8599671840'; // SantinoFurioso — verified 2026-11-03

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Round a number to 2 decimal places using banker's-style truncation (toFixed).
 * @param {number} n
 * @returns {number}
 */
function _round2(n) {
  return parseFloat(n.toFixed(2));
}

// ── Exports ───────────────────────────────────────────────────────────────────

/**
 * Return the split config row for channelId, or null if the channel is not
 * a collaborative channel.
 *
 * @param {number} channelId
 * @returns {Promise<{
 *   id: number,
 *   channel_id: number,
 *   carlos_pct: number,
 *   platform_pct: number,
 *   contributor_pool_pct: number,
 *   min_videos_to_qualify: number,
 *   split_method: string,
 * }|null>}
 */
async function getChannelSplitConfig(channelId) {
  const { rows } = await query(
    `SELECT id, channel_id,
            carlos_pct::float            AS carlos_pct,
            platform_pct::float          AS platform_pct,
            contributor_pool_pct::float  AS contributor_pool_pct,
            min_videos_to_qualify,
            split_method
     FROM channel_revenue_splits
     WHERE channel_id = $1
     LIMIT 1`,
    [Number(channelId)]
  );
  return rows[0] || null;
}

/**
 * Record a creator's consent to contribute to a collaborative channel, then
 * migrate their videos from their source channel to the destination channel.
 *
 * Idempotent: if the contributor row already exists and is active, it re-runs
 * the migration (safe re-run if videos weren't moved on the first attempt) and
 * updates the video count.
 *
 * @param {number} channelId        — destination channel (collaborative)
 * @param {string} creatorId        — users.id of the consenting creator
 * @param {number} sourceChannelId  — their origin channel to pull videos from
 * @returns {Promise<{ contributor_id: number, video_count: number }>}
 */
async function recordContributorConsent(channelId, creatorId, sourceChannelId) {
  channelId       = Number(channelId);
  sourceChannelId = Number(sourceChannelId);
  creatorId       = String(creatorId);

  const client = await getClient();
  try {
    await client.query('BEGIN');

    // Upsert contributor row — is_active forced true on re-consent.
    const contribRes = await client.query(
      `INSERT INTO channel_contributors
         (channel_id, creator_id, consented_at, is_active, video_count)
       VALUES ($1, $2, NOW(), true, 0)
       ON CONFLICT (channel_id, creator_id) DO UPDATE
         SET consented_at = EXCLUDED.consented_at,
             is_active    = true
       RETURNING id`,
      [channelId, creatorId]
    );
    const contributorId = contribRes.rows[0].id;

    // Migrate videos (inside same tx so consent + move are atomic).
    await _migrateVideosInTx(client, creatorId, sourceChannelId, channelId);

    // Recount videos now sitting in the destination channel.
    const countRes = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM channel_videos
       WHERE channel_id  = $1
         AND uploader_id = $2
         AND status      = 'published'`,
      [channelId, creatorId]
    );
    const videoCount = countRes.rows[0].cnt;

    await client.query(
      `UPDATE channel_contributors
       SET video_count = $1
       WHERE id = $2`,
      [videoCount, contributorId]
    );

    await client.query('COMMIT');

    logger.info('[collaborativeChannel] contributor consent recorded', {
      channelId, creatorId, sourceChannelId, videoCount,
    });

    return { contributor_id: contributorId, video_count: videoCount };
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error('[collaborativeChannel] recordContributorConsent failed', {
      channelId, creatorId, sourceChannelId, error: err.message,
    });
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Move all published videos owned by creatorId from sourceChannelId to
 * destChannelId, then refresh the channel_contributors.video_count for that
 * creator in destChannelId.
 *
 * Can be called standalone (outside a transaction) — creates its own tx.
 * Internally used by recordContributorConsent inside an existing tx via
 * _migrateVideosInTx.
 *
 * @param {string} creatorId
 * @param {number} sourceChannelId
 * @param {number} destChannelId
 * @returns {Promise<{ moved: number, video_count: number }>}
 */
async function migrateCreatorVideosToChannel(creatorId, sourceChannelId, destChannelId) {
  creatorId       = String(creatorId);
  sourceChannelId = Number(sourceChannelId);
  destChannelId   = Number(destChannelId);

  const client = await getClient();
  try {
    await client.query('BEGIN');

    const moved = await _migrateVideosInTx(client, creatorId, sourceChannelId, destChannelId);

    // Refresh video_count in channel_contributors if a contributor row exists.
    const countRes = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM channel_videos
       WHERE channel_id  = $1
         AND uploader_id = $2
         AND status      = 'published'`,
      [destChannelId, creatorId]
    );
    const videoCount = countRes.rows[0].cnt;

    await client.query(
      `UPDATE channel_contributors
       SET video_count = $1
       WHERE channel_id = $2 AND creator_id = $3`,
      [videoCount, destChannelId, creatorId]
    );

    await client.query('COMMIT');

    logger.info('[collaborativeChannel] videos migrated', {
      creatorId, sourceChannelId, destChannelId, moved, videoCount,
    });

    return { moved, video_count: videoCount };
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error('[collaborativeChannel] migrateCreatorVideosToChannel failed', {
      creatorId, sourceChannelId, destChannelId, error: err.message,
    });
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Internal helper: run the UPDATE inside an existing pg client transaction.
 * Returns number of rows moved.
 */
async function _migrateVideosInTx(client, creatorId, sourceChannelId, destChannelId) {
  const res = await client.query(
    `UPDATE channel_videos
     SET channel_id = $1,
         updated_at = NOW()
     WHERE channel_id  = $2
       AND uploader_id = $3
       AND status      = 'published'`,
    [destChannelId, sourceChannelId, creatorId]
  );
  return res.rowCount;
}

/**
 * Return all active contributors to a channel whose video_count is at or
 * above the split config's min_videos_to_qualify threshold.
 *
 * @param {number} channelId
 * @returns {Promise<Array<{ id: number, creator_id: string, video_count: number }>>}
 */
async function getQualifyingContributors(channelId) {
  channelId = Number(channelId);

  const config = await getChannelSplitConfig(channelId);
  if (!config) return [];

  const { rows } = await query(
    `SELECT cc.id, cc.creator_id, cc.video_count
     FROM channel_contributors cc
     WHERE cc.channel_id  = $1
       AND cc.is_active   = true
       AND cc.video_count >= $2
     ORDER BY cc.consented_at ASC`,
    [channelId, config.min_videos_to_qualify]
  );
  return rows;
}

/**
 * Compute the earnings breakdown for a single subscription payment.
 *
 * Distribution:
 *   carlos_share   = grossAmount × carlos_pct / 100
 *   platform_share = grossAmount × platform_pct / 100
 *   pool           = grossAmount × contributor_pool_pct / 100
 *   per_creator    = pool / qualifying.length  (equal split)
 *
 * Rounding: each per-creator amount is rounded to 2dp; any rounding surplus is
 * added to the last element of per_creator_shares so the sum equals pool exactly.
 *
 * Returns null if the channel has no split config (caller should fall back to
 * default single-creator flow).
 *
 * @param {number} channelId
 * @param {number} grossAmount  — subscription price paid by the subscriber
 * @returns {Promise<{
 *   carlos_share: number,
 *   platform_share: number,
 *   pool: number,
 *   per_creator_shares: Array<{ creator_id: string, amount: number }>,
 *   qualifying_count: number,
 * }|null>}
 */
async function computeContributorEarnings(channelId, grossAmount) {
  channelId   = Number(channelId);
  grossAmount = parseFloat(grossAmount);

  if (!Number.isFinite(grossAmount) || grossAmount <= 0) return null;

  const config = await getChannelSplitConfig(channelId);
  if (!config) return null;

  const carlosShare   = _round2(grossAmount * config.carlos_pct / 100);
  const platformShare = _round2(grossAmount * config.platform_pct / 100);
  const pool          = _round2(grossAmount * config.contributor_pool_pct / 100);

  const qualifiers = await getQualifyingContributors(channelId);

  if (qualifiers.length === 0) {
    // No qualified contributors yet — pool accrues to carlos to avoid dead money.
    logger.warn('[collaborativeChannel] computeContributorEarnings: no qualified contributors', {
      channelId, grossAmount,
    });
    return {
      carlos_share:      _round2(carlosShare + pool),
      platform_share:    platformShare,
      pool,
      per_creator_shares: [],
      qualifying_count:  0,
    };
  }

  const rawPerCreator = pool / qualifiers.length;
  const perCreatorShares = qualifiers.map(({ creator_id }) => ({
    creator_id,
    amount: _round2(rawPerCreator),
  }));

  // Distribute rounding remainder to the first qualifier so the sum is exact.
  const allocated = perCreatorShares.reduce((s, r) => s + r.amount, 0);
  const remainder = _round2(pool - allocated);
  if (remainder !== 0) {
    perCreatorShares[0].amount = _round2(perCreatorShares[0].amount + remainder);
  }

  return {
    carlos_share:      carlosShare,
    platform_share:    platformShare,
    pool,
    per_creator_shares: perCreatorShares,
    qualifying_count:  qualifiers.length,
  };
}

/**
 * Insert creator_earnings rows for a collaborative channel subscription payment.
 * Writes one row for Carlos (CARLOS_USER_ID) and one row per qualifying
 * contributor. The platform_share is retained (no creator_earnings row).
 *
 * Must be called AFTER the subscription grant is committed.
 * Idempotent: uses ON CONFLICT DO NOTHING on (source_payment_id, creator_id).
 *
 * @param {object} opts
 * @param {number}  opts.channelId
 * @param {number}  opts.grossAmount
 * @param {string}  opts.sourcePaymentId   — unique payment reference (for dedup)
 * @param {string}  opts.subscriberId      — users.id of the paying subscriber (for metadata)
 * @param {number}  opts.earningsHoldHours — from monetizationConfig.EARNINGS_HOLD_HOURS
 * @returns {Promise<{ inserted: number, breakdown: object|null }>}
 */
async function recordCollaborativeEarnings({ channelId, grossAmount, sourcePaymentId, subscriberId, earningsHoldHours }) {
  channelId         = Number(channelId);
  grossAmount       = parseFloat(grossAmount);
  sourcePaymentId   = String(sourcePaymentId);
  earningsHoldHours = Number(earningsHoldHours) || 6;

  const breakdown = await computeContributorEarnings(channelId, grossAmount);
  if (!breakdown) {
    // No split config — caller should use default path.
    return { inserted: 0, breakdown: null };
  }

  const now = new Date();
  const availableAt = new Date(now.getTime() + earningsHoldHours * 60 * 60 * 1000);
  const periodMonth = new Date(now.getFullYear(), now.getMonth(), 1);

  const rows = [];

  // Carlos's share — keyed under a distinct source_payment_id suffix so it
  // doesn't collide with per-contributor rows sharing the same payment ID.
  if (breakdown.carlos_share > 0) {
    rows.push({
      creator_id:       CARLOS_USER_ID,
      amount_gross:     grossAmount,
      amount_creator:   breakdown.carlos_share,
      amount_platform:  0,
      source_ref:       `${sourcePaymentId}:carlos`,
      metadata:         { source: 'collaborative_channel', role: 'owner', channel_id: channelId, subscriber_id: subscriberId },
    });
  }

  // Per-contributor shares.
  for (const { creator_id, amount } of breakdown.per_creator_shares) {
    if (amount > 0) {
      rows.push({
        creator_id,
        amount_gross:    grossAmount,
        amount_creator:  amount,
        amount_platform: 0,
        source_ref:      `${sourcePaymentId}:contrib:${creator_id}`,
        metadata:        { source: 'collaborative_channel', role: 'contributor', channel_id: channelId, subscriber_id: subscriberId },
      });
    }
  }

  let inserted = 0;
  for (const row of rows) {
    try {
      const res = await query(
        `INSERT INTO creator_earnings
           (creator_id, amount_gross, amount_creator, amount_platform,
            status, available_at, source_payment_id, period_month, metadata)
         VALUES ($1, $2, $3, $4, 'holding', $5, $6, $7, $8::jsonb)
         ON CONFLICT (source_payment_id, creator_id)
           WHERE source_payment_id IS NOT NULL
           DO NOTHING`,
        [
          row.creator_id,
          row.amount_gross,
          row.amount_creator,
          row.amount_platform,
          availableAt,
          row.source_ref,
          periodMonth,
          JSON.stringify(row.metadata),
        ]
      );
      inserted += res.rowCount;
    } catch (err) {
      logger.warn('[collaborativeChannel] creator_earnings insert failed', {
        creator_id: row.creator_id, source_ref: row.source_ref, error: err.message,
      });
    }
  }

  logger.info('[collaborativeChannel] recordCollaborativeEarnings', {
    channelId, grossAmount, sourcePaymentId, inserted,
    carlos_share: breakdown.carlos_share,
    platform_share: breakdown.platform_share,
    qualifying_count: breakdown.qualifying_count,
  });

  return { inserted, breakdown };
}

module.exports = {
  getChannelSplitConfig,
  recordContributorConsent,
  migrateCreatorVideosToChannel,
  getQualifyingContributors,
  computeContributorEarnings,
  recordCollaborativeEarnings,
  CARLOS_USER_ID,
};
