'use strict';
/**
 * survey-exposed-spun-pigs.js
 *
 * Standalone script — sends individual Telegram DMs inviting creators to join
 * the "Exposed Spun Pigs" collaborative channel.
 *
 * Run from the pnptv-bot container:
 *   docker exec pnptv-bot node apps/backend/scripts/survey-exposed-spun-pigs.js
 *
 * SAFE TO require() — does NOT auto-run a main() at the bottom.
 * Call main() explicitly: node -e "require('./survey-exposed-spun-pigs').main().catch(console.error)"
 * or just run the script file (which only calls main() when invoked directly).
 *
 * Creators without a Telegram ID are handled via in-app notification
 * (notifications table) or logged for manual follow-up.
 *
 * Consent is NOT recorded here — it happens when a creator replies YES to
 * the bot (handled by collabChannelHandler.js).
 */

const path = require('path');
const dotenv = require('dotenv');

// Load env the same way bot.js does.
if (process.env.NODE_ENV === 'production') {
  dotenv.config({ path: path.resolve(process.cwd(), '.env.production'), allowEmptyValues: true });
  dotenv.config({ path: path.resolve(process.cwd(), '.env'), allowEmptyValues: true, override: false });
} else {
  dotenv.config({ allowEmptyValues: true });
}

// ── Target creators (Maikelcanti excluded — suspended) ────────────────────────
// telegram is bigint from DB; JS numbers are safe for Telegram IDs ≤ 2^53.
const TARGETS_WITH_TELEGRAM = [
  { username: 'AVERYPARTIES',       telegram: 5060931278, videos: 6 },
  { username: 'ATLASTROYE',         telegram: 7668185979, videos: 4 },
  { username: 'BRAZILIANCURIOUSLY', telegram: 7021612165, videos: 4 },
  { username: 'nattyboixx',         telegram: 7959433152, videos: 3 },
  { username: 'THEJURONGOTTER',     telegram: 661173078,  videos: 2 },
  { username: 'FLLBETASUB',         telegram: 8418763546, videos: 1 },
  { username: 'DaarkenRaal666',     telegram: 8721021455, videos: 1 },
];

const TARGETS_NO_TELEGRAM = [
  { username: 'ANGEL65380',     videos: 2 },
  { username: 'CHASINGTHERT',   videos: 1 },
  { username: 'CHRISTOPHERCITO',videos: 1 },
  { username: 'Hairyarabbian',  videos: 1 },
];

const CHANNEL_URL = 'https://pnptv.app';

// ── Message builder ───────────────────────────────────────────────────────────

function buildMessage(username, videos) {
  const singleVideoNote = videos === 1
    ? `\n\nYou've got 1 video in — upload one more and you unlock your share of the revenue. Easy.`
    : '';

  return `Hey @${username} 🐷✨

We're launching *Exposed Spun Pigs* — a new collective channel on PNPtv where a curated crew of creators pool content together for one shared audience.

💰 Priced at *$24.99/month* for subscribers
🔥 *70% of revenue* split equally among all contributors with 2+ videos
📼 Your content stays credited to you — we just bring the audience${singleVideoNote}

Want in? Reply *YES* to this message and we'll move your content over automatically.

—PNPtv Team 🏳️‍🌈`;
}

// ── In-app notification for no-TG creators ────────────────────────────────────

async function sendInAppNotification(username, videos) {
  const { query } = require('../config/postgres');

  const singleVideoNote = videos === 1
    ? ' Upload one more video and you unlock your revenue share.'
    : '';

  const message =
    `You're invited to join Exposed Spun Pigs — a new $24.99/month collaborative channel. ` +
    `70% of revenue is split equally among contributors with 2+ videos.${singleVideoNote} ` +
    `Reply YES to @PNPtv bot or contact the team to opt in.`;

  try {
    const userRes = await query(
      `SELECT id FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1`,
      [username]
    );
    const userId = userRes.rows[0]?.id;
    if (!userId) {
      console.log(`[no-tg] WARN: user not found in DB — ${username}`);
      return false;
    }

    await query(
      `INSERT INTO notifications
         (type, category, priority, actor_id, target_user_id, entity_type, entity_id, message, metadata)
       VALUES ('collab_channel_invite', 'announcements', 'normal', NULL, $1, 'channel', 'exposed-spun-pigs', $2, $3::jsonb)
       ON CONFLICT (type, actor_id, target_user_id, entity_type, entity_id) DO NOTHING`,
      [
        String(userId),
        message,
        JSON.stringify({ channel_slug: 'exposed-spun-pigs', video_count: videos }),
      ]
    );
    console.log(`[no-tg] IN-APP notification inserted for @${username} (id=${userId})`);
    return true;
  } catch (err) {
    console.error(`[no-tg] failed to insert notification for @${username}: ${err.message}`);
    return false;
  }
}

// ── Delay helper ──────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const { initializePostgres } = require('../config/postgres');
  await initializePostgres();
  console.log('[survey] Postgres connected.');

  // Require the bot to get the Telegram client.
  // The bot module exports the bot instance after it has been initialized.
  // We use a minimal approach: create a Telegraf instance with just the token
  // so we don't trigger the full bot startup (webhooks, middleware, etc.).
  const { Telegraf } = require('telegraf');
  const token = process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new Error('survey: BOT_TOKEN or TELEGRAM_BOT_TOKEN env var is required');
  }
  const tg = new Telegraf(token);

  console.log(`[survey] Sending DMs to ${TARGETS_WITH_TELEGRAM.length} creators with Telegram...`);

  for (const target of TARGETS_WITH_TELEGRAM) {
    const text = buildMessage(target.username, target.videos);
    try {
      await tg.telegram.sendMessage(target.telegram, text, { parse_mode: 'Markdown' });
      console.log(`[survey] SENT -> @${target.username} (tg: ${target.telegram}, videos: ${target.videos})`);
    } catch (err) {
      console.error(`[survey] FAILED -> @${target.username} (tg: ${target.telegram}): ${err.message}`);
    }
    await sleep(500);
  }

  console.log(`\n[survey] Handling ${TARGETS_NO_TELEGRAM.length} creators without Telegram...`);

  for (const target of TARGETS_NO_TELEGRAM) {
    const sent = await sendInAppNotification(target.username, target.videos);
    if (!sent) {
      console.log(`[survey] MANUAL FOLLOW-UP NEEDED: @${target.username} (${target.videos} video${target.videos > 1 ? 's' : ''}) — no Telegram, in-app notification failed`);
    }
    await sleep(200);
  }

  console.log('\n[survey] Done. Consent will be recorded when creators reply YES to the bot.');
  process.exit(0);
}

// Only auto-run when invoked directly, not when require()'d by another script.
if (require.main === module) {
  main().catch((err) => {
    console.error('[survey] Fatal error:', err.message);
    process.exit(1);
  });
}

module.exports = { main, buildMessage, TARGETS_WITH_TELEGRAM, TARGETS_NO_TELEGRAM };
