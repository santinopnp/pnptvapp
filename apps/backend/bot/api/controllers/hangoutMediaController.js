'use strict';

/**
 * hangoutMediaController.js
 *
 * Handles media uploads for hangout group chats with per-hangout subdirectories.
 * Media is processed locally (thumbnails, compression) and then sent to the
 * hangout's Matrix room as the single source of truth.
 *
 *   POST /api/webapp/hangouts/groups/:id/media
 *     multipart body:
 *       - media   (File)   required  -- image (max 10 MB) or video (max 50 MB)
 *       - content (string) optional  -- caption text (max 500 chars)
 */

const { query } = require('../../../config/postgres');
const logger = require('../../../utils/logger');
const { processHangoutMedia } = require('../../../services/hangoutMediaService');
const BlockedUser = require('../../../models/blockedUser');
const NotificationEmitter = require('../../../services/notificationEmitter');
const { getRedis } = require('../../../config/redis');

// ── Helpers ──────────────────────────────────────────────────────────────────

const authGuard = (req, res) => {
  const user = req.session?.user;
  if (!user) {
    res.status(401).json({ error: 'Not authenticated' });
    return null;
  }
  return user;
};

const APP_PUBLIC_URL = process.env.APP_PUBLIC_URL || 'https://pnptv.app';

// ── POST /api/webapp/hangouts/groups/:id/media ──────────────────────────────

const uploadHangoutMedia = async (req, res) => {
  const user = authGuard(req, res);
  if (!user) return;

  const groupId = parseInt(req.params.id, 10);
  if (!Number.isFinite(groupId)) {
    return res.status(400).json({ error: 'Invalid group ID' });
  }

  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }

  try {
    // Auto-join main group if not already a member
    await query(
      `INSERT INTO hangout_group_members (group_id, user_id, role)
       SELECT id, $1, 'member' FROM hangout_groups WHERE is_main = true
       ON CONFLICT DO NOTHING`,
      [user.id]
    );

    // Creator bypass: the hangout creator (or parent creator) can always upload media
    const { rows: [creatorBypassRow] } = await query(
      `SELECT 1 FROM hangout_groups h
       WHERE h.id = $1
         AND (h.creator_id = $2
              OR EXISTS (
                SELECT 1 FROM hangout_groups p
                WHERE p.id = h.parent_group_id AND p.creator_id = $2
              ))
       LIMIT 1`,
      [groupId, String(user.id)]
    );
    const isHangoutCreator = !!creatorBypassRow;

    // Membership check — topics fall back to the parent group's membership row
    // (members who joined before a topic existed have no topic row; a ban or
    // mute on the parent must also apply inside its topics).
    // PRIME co-founder hangout topics auto-join qualifying members.
    const { rows: memberRows } = await query(
      `SELECT m.is_banned, m.is_muted, m.muted_until, m.role
       FROM hangout_group_members m
       WHERE m.user_id = $2
         AND m.group_id IN (
           SELECT $1::int
           UNION
           SELECT parent_group_id FROM hangout_groups WHERE id = $1 AND parent_group_id IS NOT NULL
         )
       ORDER BY m.is_banned DESC NULLS LAST, m.is_muted DESC NULLS LAST`,
      [groupId, user.id]
    );
    if (!isHangoutCreator && memberRows.length === 0) {
      const { rows: [grpInfo] } = await query(
        'SELECT parent_group_id FROM hangout_groups WHERE id = $1', [groupId]
      );
      const {
        SANTINO_PRIME_HANGOUT_GROUP_ID,
      } = require('../../../config/monetizationConfig');
      const gid = Number(groupId);
      const pid = grpInfo?.parent_group_id != null ? Number(grpInfo.parent_group_id) : null;
      const isPrimeRoom = gid === SANTINO_PRIME_HANGOUT_GROUP_ID
        || pid === SANTINO_PRIME_HANGOUT_GROUP_ID;
      if (isPrimeRoom) {
        const EntitlementAccessService = require('../../../services/entitlementAccessService');
        const qualifies = await EntitlementAccessService.hasQualifyingPrimeEntitlement(user.id);
        if (!qualifies) return res.status(403).json({ error: 'Not a member of this group' });
        await query(
          `INSERT INTO hangout_group_members (group_id, user_id, role)
           SELECT g.id, $2, 'member' FROM hangout_groups g
           WHERE g.id = COALESCE($3::int, $1) OR g.parent_group_id = COALESCE($3::int, $1)
           ON CONFLICT DO NOTHING`,
          [groupId, user.id, grpInfo?.parent_group_id ?? null]
        );
      } else {
        return res.status(403).json({ error: 'Not a member of this group' });
      }
    }
    if (memberRows[0]?.is_banned) {
      return res.status(403).json({ error: 'You are banned from this group' });
    }
    // Mute check
    if (memberRows[0]?.is_muted) {
      if (!memberRows[0].muted_until || new Date(memberRows[0].muted_until) > new Date()) {
        return res.status(403).json({ error: 'You are muted in this group' });
      }
    }

    // Resolve group settings — topics inherit read_only/slow_mode/allow_media from parent
    const { rows: groupSettingsRows } = await query(
      `SELECT creator_id, name, allow_media, is_read_only, slow_mode_seconds
       FROM hangout_groups
       WHERE id = COALESCE(
         (SELECT parent_group_id FROM hangout_groups WHERE id = $1 AND parent_group_id IS NOT NULL),
         $1
       )`,
      [groupId]
    );
    const isOwnerOrMod = isHangoutCreator
      || memberRows.some((r) => !r.is_banned && ['owner', 'admin', 'moderator'].includes(r.role));

    if (groupSettingsRows[0]?.is_read_only && !isOwnerOrMod) {
      return res.status(403).json({ error: 'This group is read-only' });
    }
    if (groupSettingsRows[0]?.allow_media === false) {
      return res.status(403).json({ error: 'Media uploads are disabled in this group' });
    }
    // Slow mode
    if ((groupSettingsRows[0]?.slow_mode_seconds || 0) > 0 && !isOwnerOrMod) {
      const { rows: lastMsgRows } = await query(
        `SELECT created_at FROM chat_messages WHERE room = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT 1`,
        [`hangout:${groupId}`, user.id]
      );
      if (lastMsgRows.length > 0) {
        const elapsed = (Date.now() - new Date(lastMsgRows[0].created_at).getTime()) / 1000;
        if (elapsed < groupSettingsRows[0].slow_mode_seconds) {
          return res.status(429).json({ error: `Slow mode: wait ${Math.ceil(groupSettingsRows[0].slow_mode_seconds - elapsed)}s` });
        }
      }
    }

    // Block check: group creator blocked uploader OR uploader blocked group creator
    const creatorId = groupSettingsRows[0]?.creator_id;
    const groupName = groupSettingsRows[0]?.name || `Hangout ${groupId}`;
    if (creatorId && String(creatorId) !== String(user.id)) {
      const [blockedByCreator, blockedByUser] = await Promise.all([
        BlockedUser.isBlocked(creatorId, user.id),
        BlockedUser.isBlocked(user.id, creatorId),
      ]);
      if (blockedByCreator || blockedByUser) {
        return res.status(403).json({ error: 'Cannot upload media in this group' });
      }
    }

    const msgType = (req.body?.messageType === 'video_note' ? 'video_note' : 'text');

    // Process the media into per-hangout directory (thumbnails, compression)
    const mediaResult = await processHangoutMedia(req.file, groupId, user.id, { messageType: msgType });
    const caption = (req.body?.content || '').trim().slice(0, 500) || null;

    // MediaRecorder webm/ogg files carry no duration header, so the browser
    // shows 0:00 / Infinity until fully downloaded. The client knows the real
    // recording length — accept it (clamped) as the initial duration.
    const clientDuration = Number.parseFloat(req.body?.duration);
    if (Number.isFinite(clientDuration) && clientDuration > 0 && clientDuration <= 3600
        && (mediaResult.mediaType === 'audio' || mediaResult.mediaType === 'video')) {
      mediaResult.metadata = { ...(mediaResult.metadata || {}), duration: Math.round(clientDuration * 10) / 10 };
    }

    // ── Insert into PG + broadcast via Socket.IO ──
    const isValidPhoto = (p) => p && typeof p === 'string' && (p.startsWith('/') || p.startsWith('http'));
    const photoResult = await query('SELECT photo_file_id FROM users WHERE id = $1', [user.id]);
    const rawPhoto = photoResult.rows[0]?.photo_file_id || user.photoUrl || null;
    const photoUrl = isValidPhoto(rawPhoto) ? rawPhoto : null;

    const room = `hangout:${groupId}`;
    const { rows: insertedRows } = await query(
      `INSERT INTO chat_messages (room, user_id, username, first_name, photo_url, content,
         media_url, media_type, media_mime, media_thumb_url, media_width, media_height, media_metadata, message_type)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING id, room, user_id, username, first_name, photo_url, content,
                 media_url, media_type, media_mime, media_thumb_url,
                 media_width, media_height, media_metadata, reply_to_id, message_type, created_at`,
      [
        room, user.id, user.username || null, user.firstName || user.first_name || null, photoUrl, caption,
        mediaResult.mediaUrl, mediaResult.mediaType, mediaResult.mediaMime,
        mediaResult.thumbUrl || null, mediaResult.width || null, mediaResult.height || null,
        mediaResult.metadata ? JSON.stringify(mediaResult.metadata) : null,
        msgType,
      ]
    );
    const msg = { ...insertedRows[0], photo_url: isValidPhoto(insertedRows[0].photo_url) ? insertedRows[0].photo_url : null };

    // Touch activity timestamp
    await query('UPDATE hangout_groups SET last_activity_at = NOW() WHERE id = $1', [groupId]);

    // Broadcast via Socket.IO
    const io = req.app.get('io');
    if (io) {
      io.to(room).emit('chat:message', msg);
    }

    // Slack hangout bridge — notify creator channel of member media (fire-and-forget)
    (async () => {
      try {
        const slackHangoutBridgeService = require('../../../services/slackHangoutBridgeService');
        await slackHangoutBridgeService.notifyHangoutMessage(groupId, msg, user);
      } catch (_) {}
    })();

    // ── Webapp → Telegram bridge: forward media to linked Telegram group ──
    (async () => {
      try {
        const { rows: tgRows } = await query(
          `SELECT COALESCE(p.telegram_chat_id, g.telegram_chat_id) AS tg_chat_id,
                  g.telegram_topic_id
           FROM hangout_groups g
           LEFT JOIN hangout_groups p ON p.id = g.parent_group_id
           WHERE g.id = $1
             AND COALESCE(p.telegram_chat_id, g.telegram_chat_id) IS NOT NULL`,
          [groupId]
        );
        if (tgRows.length === 0) return;
        const tgChatId = tgRows[0].tg_chat_id;
        const tgThreadId = tgRows[0].telegram_topic_id || undefined;
        const { getBotInstance } = require('../../core/bot');
        const bot = getBotInstance();
        if (!bot) return;
        const senderName = user.firstName || user.first_name || user.username || 'User';
        const mediaCaption = caption ? `${senderName}: ${caption}` : senderName;
        const fullMediaUrl = mediaResult.mediaUrl?.startsWith('/') ? `${APP_PUBLIC_URL}${mediaResult.mediaUrl}` : mediaResult.mediaUrl;

        let tgResult;
        if (mediaResult.mediaType === 'image' && fullMediaUrl) {
          tgResult = await bot.telegram.sendPhoto(tgChatId, fullMediaUrl, { caption: mediaCaption, message_thread_id: tgThreadId });
        } else if ((mediaResult.mediaType === 'video' || mediaResult.mediaType === 'video_note') && fullMediaUrl) {
          if (msgType === 'video_note') {
            // Video notes (circular Telegram-style) must be uploaded as a file buffer, not a URL.
            // Webapp-uploaded video notes don't have a Telegram file_id — skip TG mirror.
            // TODO: download the file locally and re-upload via sendVideoNote when needed.
          } else {
            tgResult = await bot.telegram.sendVideo(tgChatId, fullMediaUrl, { caption: mediaCaption, message_thread_id: tgThreadId });
          }
        } else if (mediaResult.mediaType === 'audio' && fullMediaUrl) {
          tgResult = await bot.telegram.sendVoice(tgChatId, fullMediaUrl, { caption: mediaCaption, message_thread_id: tgThreadId });
        } else if (fullMediaUrl) {
          tgResult = await bot.telegram.sendMessage(tgChatId, `${senderName} sent a file: ${fullMediaUrl}`, { message_thread_id: tgThreadId });
        }
        // Store TG message ID so edits/deletes can be synced
        if (tgResult?.message_id && msg.id) {
          await query(
            `UPDATE chat_messages SET media_metadata = COALESCE(media_metadata, '{}'::jsonb) || $1::jsonb WHERE id = $2`,
            [JSON.stringify({ source: 'webapp', telegramMsgId: tgResult.message_id, telegramChatId: String(tgChatId) }), msg.id]
          );
        }
      } catch (bridgeErr) {
        logger.warn('[App→TG Bridge] REST media forward failed', { error: bridgeErr.message, groupId });
      }
    })();

    // Push notifications to offline members (fire-and-forget)
    const firstName = user.firstName || user.first_name || null;
    (async () => {
      try {
        // Skip banned members and anyone who muted this hangout's notifications
        const membersResult = await query(
          `SELECT user_id FROM hangout_group_members
           WHERE group_id = $1 AND user_id != $2
             AND (is_banned = false OR is_banned IS NULL)
             AND COALESCE(notification_mode, 'all') <> 'muted'`,
          [groupId, user.id]
        );
        const memberIds = membersResult.rows.map(r => r.user_id);
        if (memberIds.length === 0) return;

        const roomSockets = io ? await io.in(room).fetchSockets() : [];
        const onlineUserIds = new Set(roomSockets.map(s => String(s.data?.user?.id)).filter(Boolean));
        const offlineIds = memberIds.filter(id => !onlineUserIds.has(String(id)));
        if (offlineIds.length === 0) return;

        const redis = getRedis();
        const senderName = user.username || firstName || 'Someone';
        const preview = msgType === 'video_note'
          ? 'sent a video message'
          : mediaResult.mediaType === 'video' ? 'sent a video' : mediaResult.mediaType === 'audio' ? 'sent a voice message' : 'sent a photo';

        await Promise.allSettled(offlineIds.map(async (targetId) => {
          const countKey = `hangout:unread:${groupId}:${targetId}`;
          const unread = await redis.incr(countKey);
          if (unread === 1) await redis.expire(countKey, 86400);

          const msgText = unread === 1
            ? `${senderName} ${preview}`
            : `${unread} new messages — ${senderName} ${preview}`;

          await NotificationEmitter.emit({
            type: 'group_message',
            category: 'hangouts',
            priority: 'normal',
            actorId: user.id,
            targetUserId: targetId,
            entityType: 'hangout',
            entityId: String(groupId),
            message: msgText,
            metadata: {
              groupId, groupName, senderId: user.id, senderName,
              unreadCount: unread, url: `/hangouts/${groupId}`,
              pushTitle: groupName, pushBody: msgText, pushTag: `hangout-${groupId}`,
            },
          });
        }));
      } catch (notifErr) {
        logger.warn('uploadHangoutMedia push notification error', { error: notifErr.message, groupId });
      }
    })();

    res.status(201).json({ success: true, message: msg });

    // For videos: ffmpeg + ffprobe run after the response is already sent.
    // Once done, patch the DB row and notify clients via socket so the thumbnail
    // and duration appear without the user having waited for them.
    if (mediaResult.backgroundTask) {
      mediaResult.backgroundTask.then(async ({ thumbUrl, probeData = {}, transcoded }) => {
        if (!thumbUrl && !probeData?.duration && !probeData?.width && !transcoded) return;
        try {
          // Only overwrite the client-supplied duration when ffprobe found one.
          const metaPatch = {
            codec: probeData.codec || null,
            fileSize: probeData.fileSize || null,
          };
          if (probeData.duration) metaPatch.duration = probeData.duration;
          await query(
            `UPDATE chat_messages
               SET media_thumb_url = COALESCE($1, media_thumb_url),
                   media_width      = COALESCE($2::int, media_width),
                   media_height     = COALESCE($3::int, media_height),
                   media_metadata   = COALESCE(media_metadata, '{}'::jsonb) || $4::jsonb,
                   media_url        = COALESCE($6, media_url),
                   media_mime       = COALESCE($7, media_mime)
             WHERE id = $5`,
            [
              thumbUrl || null,
              probeData.width || null,
              probeData.height || null,
              JSON.stringify(metaPatch),
              msg.id,
              transcoded?.mediaUrl || null,
              transcoded?.mediaMime || null,
            ]
          );
          if (io) {
            io.to(room).emit('hangout:media:ready', {
              messageId: msg.id,
              room,
              media_thumb_url: thumbUrl || null,
              media_width: probeData.width || null,
              media_height: probeData.height || null,
              media_url: transcoded?.mediaUrl || null,
              media_mime: transcoded?.mediaMime || null,
              duration: probeData.duration || null,
            });
          }
          // Original webm is no longer referenced — remove it once clients
          // that started streaming it have had time to switch over.
          if (transcoded?.originalPath) {
            const t = setTimeout(() => {
              require('fs').promises.unlink(transcoded.originalPath).catch(() => {});
            }, 5 * 60 * 1000);
            if (typeof t.unref === 'function') t.unref();
          }
        } catch (bgErr) {
          logger.warn('uploadHangoutMedia: background video patch failed', { error: bgErr.message, msgId: msg.id });
        }
      }).catch((e) => logger.warn('uploadHangoutMedia: backgroundTask rejected', { error: e.message }));
    }

    return;
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.userMessage || err.message });
    }
    logger.error('uploadHangoutMedia error', err);
    return res.status(500).json({ error: 'Failed to upload media' });
  }
};

module.exports = {
  uploadHangoutMedia,
};
