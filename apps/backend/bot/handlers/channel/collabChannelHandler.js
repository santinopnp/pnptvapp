'use strict';
/**
 * collabChannelHandler.js
 *
 * Handles "YES" replies from the 11 targeted creators who received the
 * Exposed Spun Pigs survey DM. When a matching creator sends "YES" to the bot
 * via a private chat, this handler:
 *
 *  1. Verifies the sender is one of the 11 target Telegram IDs.
 *  2. Looks up their users row.
 *  3. Finds the "Exposed Spun Pigs" channel (slug: exposed-spun-pigs).
 *  4. Finds the creator's origin channel (first channel they own with
 *     access_type = 'free' that still has published videos).
 *  5. Calls recordContributorConsent() — upserts the contributor row and
 *     moves all published videos from their origin channel to ESP.
 *  6. Replies with a warm confirmation.
 *
 * Registration: call registerCollabChannelHandler(bot) from bot.js handlerList.
 */

const logger = require('../../../utils/logger');
const collaborativeChannelService = require('../../../services/collaborativeChannelService');
const { query } = require('../../../config/postgres');

// ── Config ────────────────────────────────────────────────────────────────────

const COLLAB_CHANNEL_SLUG = 'exposed-spun-pigs';

// Telegram IDs of the 11 target creators (bigint in DB, but JS number is safe).
// Maikelcanti (7894585080) is excluded — suspended.
const TARGET_TELEGRAM_IDS = new Set([
  5060931278, // AVERYPARTIES
  7668185979, // ATLASTROYE
  7021612165, // BRAZILIANCURIOUSLY
  7959433152, // nattyboixx
  661173078,  // THEJURONGOTTER
  8418763546, // FLLBETASUB
  8721021455, // DaarkenRaal666
]);

// ── Handler ───────────────────────────────────────────────────────────────────

async function handleYesReply(ctx) {
  const telegramId = ctx.from?.id;
  if (!telegramId || !TARGET_TELEGRAM_IDS.has(telegramId)) {
    return; // Not one of our targets — let other handlers proceed.
  }

  // Private chats only — we don't want a group message of "yes" to trigger this.
  const chatType = ctx.chat?.type;
  if (chatType !== 'private') return;

  logger.info('[collabChannel] YES reply received', { telegramId });

  try {
    // Resolve user row by telegram column.
    const userRes = await query(
      `SELECT id, username FROM users WHERE telegram = $1::text LIMIT 1`,
      [String(telegramId)]
    );
    const user = userRes.rows[0];
    if (!user) {
      await ctx.reply(
        "Hmm, I couldn't find your account. Please make sure you've signed up at pnptv.app first, then try again."
      );
      return;
    }

    // Resolve the "Exposed Spun Pigs" channel.
    const channelRes = await query(
      `SELECT id FROM creator_channels WHERE slug = $1 LIMIT 1`,
      [COLLAB_CHANNEL_SLUG]
    );
    const destChannel = channelRes.rows[0];
    if (!destChannel) {
      logger.error('[collabChannel] Exposed Spun Pigs channel not found in DB');
      await ctx.reply(
        "Something went wrong on our end — the channel isn't ready yet. We'll reach out to you directly."
      );
      return;
    }

    // Find creator's origin channel: the first channel they own that still
    // has published videos. We prefer 'free' access_type since that's what
    // the demonetized channels are, but fall back to any access_type in case
    // the column was already updated.
    const originRes = await query(
      `SELECT cc.id, cc.name, cc.access_type
       FROM creator_channels cc
       JOIN channel_videos cv ON cv.channel_id = cc.id
       WHERE cc.creator_id = $1
         AND cv.uploader_id = $1
         AND cv.status = 'published'
         AND cc.id != $2
       GROUP BY cc.id, cc.name, cc.access_type
       ORDER BY (cc.access_type = 'free') DESC, cc.id ASC
       LIMIT 1`,
      [String(user.id), destChannel.id]
    );
    const originChannel = originRes.rows[0];

    if (!originChannel) {
      await ctx.reply(
        `Hey @${user.username || 'there'} — we couldn't find any published videos on your channel to move over. ` +
        `If you think this is a mistake, please reach out to the team directly.`
      );
      return;
    }

    // Record consent and migrate videos.
    const { video_count } = await collaborativeChannelService.recordContributorConsent(
      destChannel.id,
      String(user.id),
      originChannel.id
    );

    const qualifiesNow = video_count >= 2;

    const replyText = qualifiesNow
      ? `You're in! 🎉 Your ${video_count} video${video_count > 1 ? 's' : ''} have been moved to *Exposed Spun Pigs*. ` +
        `You're already earning your share of every $24.99 subscription. 🐷💰`
      : `You're in! 🎉 Your video has been moved to *Exposed Spun Pigs*. ` +
        `Upload *one more video* and you'll unlock your revenue share — 70% of every $24.99 subscription split equally among qualified contributors. 🐷`;

    await ctx.reply(replyText, { parse_mode: 'Markdown' });

    logger.info('[collabChannel] contributor consented and videos migrated', {
      userId: user.id,
      username: user.username,
      telegramId,
      destChannelId: destChannel.id,
      originChannelId: originChannel.id,
      video_count,
      qualifiesNow,
    });
  } catch (err) {
    logger.error('[collabChannel] handleYesReply error', { telegramId, error: err.message });
    await ctx.reply(
      "Something went wrong processing your reply. Please try again or contact the team."
    ).catch(() => {});
  }
}

// ── Registration ──────────────────────────────────────────────────────────────

/**
 * Register the collaborative channel YES-reply handler on the Telegraf bot.
 *
 * The hears() filter is scoped to private chats and only exact "yes" (case-
 * insensitive) messages — short enough that it won't match incidental text.
 * TARGET_TELEGRAM_IDS guard inside the handler ensures it only acts on the
 * 11 survey recipients.
 */
function registerCollabChannelHandler(bot) {
  bot.hears(/^yes$/i, handleYesReply);
  logger.info('[collabChannel] Exposed Spun Pigs consent handler registered');
}

module.exports = { registerCollabChannelHandler };
