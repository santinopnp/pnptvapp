'use strict';

/**
 * notificationEmailDelivery
 *
 * Sends notification messages to users via email.
 * Fire-and-forget — never throws.
 *
 * userId here is the INTERNAL database user id (users.id).
 * Looks up users.email before sending, with Redis caching.
 *
 * Throttle: max 10 emails/day per user via a Redis counter.
 * Never sends for noisy types: group_message, hangout_call.
 */

const logger = require('../utils/logger');
const { query } = require('../config/postgres');
const { getRedis } = require('../config/redis');

// Types that are too noisy for email delivery
const SKIP_EMAIL_TYPES = new Set(['group_message', 'hangout_call']);

// Per-user per-day email cap
const EMAIL_DAILY_MAX = 10;
const EMAIL_DAILY_TTL = 86400; // 24 hours in seconds

// Redis key TTL for cached user email addresses
const EMAIL_CACHE_TTL = 600; // 10 minutes

/**
 * Load user's email address from DB, cached in Redis.
 * Returns null if user has no email or lookup fails.
 *
 * @param {string|number} userId
 * @returns {Promise<string|null>}
 */
async function getUserEmail(userId) {
  const cacheKey = `notif:email:${userId}`;
  const redis = getRedis();

  if (redis) {
    try {
      const cached = await redis.get(cacheKey);
      if (cached !== null) {
        // Empty string cached = confirmed no email — return null
        return cached || null;
      }
    } catch (_) { /* non-fatal */ }
  }

  try {
    const { rows } = await query(
      'SELECT email FROM users WHERE id = $1',
      [String(userId)]
    );
    const email = rows[0]?.email || '';
    if (redis) {
      redis.set(cacheKey, email, 'EX', EMAIL_CACHE_TTL).catch(() => {});
    }
    return email || null;
  } catch (err) {
    logger.warn('[notificationEmailDelivery] getUserEmail error', { userId, error: err.message });
    return null;
  }
}

/**
 * Check and increment the per-user daily email counter.
 * Returns true if under the limit (send is allowed), false if capped.
 *
 * Uses INCR + EXPIRE-on-first-write (same TOCTOU-tolerant pattern as
 * NotificationThrottleService). Off-by-one under extreme concurrency is
 * acceptable for notification rate limiting.
 *
 * @param {string|number} userId
 * @returns {Promise<boolean>}
 */
async function checkAndIncrDailyLimit(userId) {
  const redis = getRedis();
  if (!redis) return true; // fail open if Redis is unavailable

  const key = `notif:email:daily:${userId}`;
  try {
    const newVal = await redis.incr(key);
    if (newVal === 1) {
      // First increment — set the 24-hour window TTL
      await redis.expire(key, EMAIL_DAILY_TTL);
    }
    if (newVal > EMAIL_DAILY_MAX) {
      // Roll back so the counter stays accurate
      await redis.decrby(key, 1);
      logger.debug('[notificationEmailDelivery] daily limit reached', {
        userId,
        current: newVal - 1,
        limit: EMAIL_DAILY_MAX,
      });
      return false;
    }
    return true;
  } catch (err) {
    logger.warn('[notificationEmailDelivery] checkAndIncrDailyLimit error', { userId, error: err.message });
    return true; // fail open
  }
}

/**
 * Map a notification type to a short email subject line.
 *
 * @param {string} type
 * @param {string|null} [actorUsername]
 * @returns {string}
 */
function buildSubject(type, actorUsername) {
  const actor = actorUsername ? `@${actorUsername}` : 'Someone';
  switch (type) {
    case 'follow':               return `${actor} followed you on PNPtv`;
    case 'like':                 return `${actor} liked your post`;
    case 'reply':                return `${actor} commented on your post`;
    case 'mention_post':         return `${actor} mentioned you in a post`;
    case 'mention_chat':         return `${actor} mentioned you in chat`;
    case 'reaction_post':        return `${actor} reacted to your post`;
    case 'reaction_chat':        return `${actor} reacted in chat`;
    case 'repost':               return `${actor} reposted your post`;
    case 'quote':                return `${actor} quoted your post`;
    case 'dm':                   return `New message from ${actor} on PNPtv`;
    case 'group_join':           return `${actor} joined your group`;
    case 'group_join_request':   return `New group join request on PNPtv`;
    case 'group_request_accepted': return 'Your group join request was accepted';
    case 'hangout_creator_joined': return 'A creator joined your hangout call';
    case 'wof_winner':           return 'You made the Wall of Fame!';
    case 'payment':              return 'Payment confirmed — PNPtv';
    case 'announcement':         return 'Announcement from PNPtv';
    case 'main_stage_join':      return 'Someone is live on PNPtv';
    case 'live_stream_started':  return 'A creator you follow is now live';
    case 'new_post':             return `${actor} shared a new post`;
    case 'bookmark':             return `${actor} bookmarked your post`;
    case 'creator_activated':    return 'Your creator account is active!';
    case 'creator_approved':     return 'Your creator application was approved';
    case 'creator_rejected':     return 'Update on your creator application';
    case 'creator_new_subscriber': return 'You have a new subscriber!';
    default:                     return 'New notification from PNPtv';
  }
}

/**
 * Build a canonical URL for a given notification type and entity.
 * Mirrors the logic in notificationEmitter.js buildNotificationUrl().
 *
 * @param {string} type
 * @param {string|null} entityType
 * @param {string|null} entityId
 * @returns {string}  Absolute URL
 */
function buildNotificationUrl(type, entityType, entityId) {
  const base = (process.env.APP_PUBLIC_URL || 'https://pnptv.app').replace(/\/$/, '');
  switch (type) {
    case 'follow':
      return entityId ? `${base}/profile/${entityId}` : `${base}/notifications`;
    case 'like':
    case 'reply':
    case 'reaction_post':
    case 'mention_post':
    case 'repost':
    case 'quote':
    case 'bookmark':
      return entityId ? `${base}/social/post/${entityId}` : `${base}/social`;
    case 'reaction_chat':
    case 'mention_chat':
    case 'group_message':
    case 'group_join':
    case 'group_join_request':
    case 'group_request_accepted':
    case 'hangout_call':
    case 'hangout_creator_joined':
      return entityId ? `${base}/chat/${entityId}` : `${base}/chat`;
    case 'dm':
      return entityId ? `${base}/dm/${entityId}` : `${base}/dm`;
    case 'wof_winner':
      return `${base}/social`;
    case 'payment':
      return `${base}/subscribe`;
    case 'live_stream_started':
    case 'main_stage_join':
      return entityId ? `${base}/live/${entityId}` : `${base}/live`;
    default:
      return `${base}/notifications`;
  }
}

/**
 * Build a minimal, readable HTML email body.
 *
 * @param {string}      message     - The notification message text
 * @param {string}      ctaUrl      - Absolute CTA link
 * @param {string}      subject     - Used as the headline
 * @returns {string}  HTML string
 */
function buildEmailHtml(message, ctaUrl, subject) {
  const safeMessage = String(message || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const safeSubject = String(subject || 'New notification')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const safeUrl = String(ctaUrl || 'https://pnptv.app')
    .replace(/"/g, '&quot;');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeSubject}</title>
</head>
<body style="margin:0;padding:0;background:#0a0a0a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0a;padding:32px 16px;">
    <tr>
      <td align="center">
        <table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#1a1a1a;border-radius:12px;overflow:hidden;">
          <!-- Header -->
          <tr>
            <td style="background:#7c3aed;padding:24px 32px;text-align:center;">
              <span style="color:#fff;font-size:22px;font-weight:700;letter-spacing:0.5px;">PNPtv!</span>
            </td>
          </tr>
          <!-- Body -->
          <tr>
            <td style="padding:32px;">
              <p style="margin:0 0 12px;color:#e5e7eb;font-size:18px;font-weight:600;">${safeSubject}</p>
              <p style="margin:0 0 28px;color:#9ca3af;font-size:15px;line-height:1.6;">${safeMessage}</p>
              <a href="${safeUrl}"
                 style="display:inline-block;background:#7c3aed;color:#fff;text-decoration:none;
                        padding:12px 28px;border-radius:8px;font-size:15px;font-weight:600;">
                View on PNPtv
              </a>
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td style="padding:16px 32px 24px;border-top:1px solid #2a2a2a;">
              <p style="margin:0;color:#6b7280;font-size:12px;line-height:1.6;">
                You're receiving this because you have email notifications enabled.
                <a href="https://pnptv.app/settings/notifications" style="color:#7c3aed;text-decoration:none;">Manage preferences</a>
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/**
 * Send a notification to a user via email.
 * Fire-and-forget: never throws.
 *
 * @param {string|number} userId
 * @param {Object} opts
 * @param {string}      opts.type
 * @param {string}      opts.message
 * @param {string|null} [opts.entityType]
 * @param {string|null} [opts.entityId]
 * @param {string|null} [opts.actorUsername]
 * @param {Object}      [opts.metadata]
 */
async function sendNotificationViaEmail(userId, { type, message, entityType = null, entityId = null, actorUsername = null, metadata = {} }) {
  try {
    // Never send for noisy real-time types
    if (SKIP_EMAIL_TYPES.has(type)) return;

    // Look up user's email address (Redis-cached 10 min)
    const email = await getUserEmail(userId);
    if (!email) return;

    // Enforce daily cap before loading the email service
    const allowed = await checkAndIncrDailyLimit(userId);
    if (!allowed) return;

    const subject = buildSubject(type, actorUsername);
    const ctaUrl = (metadata && metadata.url) || buildNotificationUrl(type, entityType, entityId);
    const html = buildEmailHtml(message, ctaUrl, subject);
    const text = `${subject}\n\n${message}\n\nView on PNPtv: ${ctaUrl}\n\nManage notification preferences: https://pnptv.app/settings/notifications`;

    const emailService = require('./emailService');
    await emailService.send({
      to: email,
      from: process.env.PNPTV_FROM_EMAIL || 'PNPtv! <noreply@pnptv.app>',
      subject,
      html,
      text,
    });

    logger.debug('[notificationEmailDelivery] sent', { userId, type, email });
  } catch (err) {
    logger.warn('[notificationEmailDelivery] sendNotificationViaEmail error', {
      userId,
      type,
      error: err.message,
    });
    // Never re-throw — this is fire-and-forget
  }
}

module.exports = { sendNotificationViaEmail };
