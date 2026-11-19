const sharp = require('sharp');
const path = require('path');
const fs = require('fs').promises;
const FileType = require('../../utils/fileType');
const ffmpeg = require('fluent-ffmpeg');
const _ffmpegStaticPath = (() => {
  try { const p = require('ffmpeg-static'); return (p && require('fs').existsSync(p)) ? p : null; } catch { return null; }
})();
if (_ffmpegStaticPath) ffmpeg.setFfmpegPath(_ffmpegStaticPath);
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const logger = require('../../../utils/logger');
const SocialPostService = require('../../../services/socialPostService');
const axios = require('axios');

const { query: dbQuery } = require('../../../config/postgres');
const NotificationEmitter = require('../../../services/notificationEmitter');
const ContentReviewService = require('../../../services/contentReviewService');
const mentionService = require('../../../services/mentionService');
const { validateTierFresh } = require('../../../services/accessService');
const { resolveUserId } = require('../../utils/helpers');
const { archivePromotedSourceForSocialPost } = require('../utils/promotedPostDeletion');
const IdentityVerificationService = require('../../../services/identityVerificationService');
const EntitlementAccessService = require('../../../services/entitlementAccessService');
const creatorGeoBlockService = require('../../../services/creatorGeoBlockService');

/**
 * Bust the Redis profile-page cache for a given user id.
 * Called after createPost / deletePost / updateProfile so the profile wall
 * reflects the change within one natural TTL cycle rather than up to 90 s late.
 * Uses SCAN instead of KEYS to avoid blocking the Redis event loop on large keyspaces.
 * Non-fatal: a Redis failure must never break the originating HTTP response.
 */
async function bustProfileCache(userId) {
  try {
    const { getRedis } = require('../../../config/redis');
    const redis = getRedis();
    const pattern = `profile:public:${userId}:*`;
    let cursor = '0';
    do {
      const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 50);
      cursor = nextCursor;
      if (keys.length > 0) {
        await redis.del(...keys);
      }
    } while (cursor !== '0');
  } catch { /* non-fatal — Redis down or key already gone */ }
}

async function extractVideoThumbnail(videoPath, thumbPath) {
  try {
    await execFileAsync('ffmpeg', [
      '-y', '-ss', '00:00:01', '-i', videoPath,
      '-frames:v', '1', '-vf', 'scale=400:-2', '-q:v', '2', thumbPath,
    ], { timeout: 30000 });
    return true;
  } catch (err) {
    logger.warn('socialController: ffmpeg thumbnail extraction failed', { videoPath, error: err.message });
    await fs.unlink(thumbPath).catch(() => {});
    return false;
  }
}

async function getVideoDurationSecs(videoPath) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', videoPath,
    ], { timeout: 30000 });
    return Math.round(parseFloat(stdout.trim()) || 0);
  } catch {
    return 0;
  }
}

const authGuard = (req, res) => {
  const user = req.session?.user;
  if (!user) { res.status(401).json({ error: 'Not authenticated' }); return null; }
  if (user.tier === 'banned') { res.status(403).json({ error: 'Account suspended', code: 'ACCOUNT_BANNED' }); return null; }
  return user;
};

const parsePostId = (req, res) => {
  const id = parseInt(req.params.postId, 10);
  if (!Number.isFinite(id) || id <= 0) { res.status(400).json({ error: 'Invalid post ID' }); return null; }
  return id;
};

/**
 * Check if a photo path is a valid web-servable URL (not a Telegram file ID).
 */
const isValidPhotoUrl = (photo) => {
  if (!photo || typeof photo !== 'string') return false;
  return photo.startsWith('/') || photo.startsWith('http');
};

// Look up fresh avatar URL from DB for the given user
const getUserPhotoFromDb = async (userId) => {
  try {
    const result = await dbQuery('SELECT photo_file_id FROM users WHERE id = $1', [userId]);
    const photo = result.rows[0]?.photo_file_id || null;
    return isValidPhotoUrl(photo) ? photo : null;
  } catch { return null; }
};

// Resolve the creator's canonical free or subscription channel id.
// Returns null if the creator has no channel of that type (rare edge-case: channel deleted).
async function resolveCreatorChannel(userId, isExclusive) {
  // Phase 1 rule (2026-07-24): creators have exactly ONE paid channel — the
  // canonical subscription channel — and no free channel. Non-exclusive posts
  // stay off channels entirely (they live on the creator's wall only, with
  // the feed showing a Subscribe CTA banner). Exclusive posts auto-mirror
  // into the canonical paid channel so subscribers see a curated premium feed.
  if (!isExclusive) return null;
  const { rows } = await dbQuery(
    `SELECT id FROM creator_channels
      WHERE creator_id = $1
        AND access_type IN ('subscription', 'paid')
        AND is_active = true
      ORDER BY created_at ASC
      LIMIT 1`,
    [String(userId)]
  );
  return rows[0]?.id ?? null;
}

// ── Feed ──────────────────────────────────────────────────────────────────────

const FREE_FEED_LIMIT = 5; // kept for reference, no longer enforced

// ── Main Stage live card injection ────────────────────────────────────────────
// Returns a synthetic feed item if the Main Stage has ≥1 human cammer on,
// or null when the stage is empty / Redis is unavailable.
// Reads mainstage:spotlight:queue (Redis list) directly — no service import
// needed, keeping the hot path cheap (one LRANGE call, cached externally by
// the rotation tick).
const MAINSTAGE_QUEUE_KEY = 'mainstage:spotlight:queue';
const MAINSTAGE_MEDIA_BOT = 'mainstage-media';

function _isHumanCammer(id) {
  const s = String(id || '');
  if (!s) return false;
  if (s === MAINSTAGE_MEDIA_BOT) return false;
  if (s.startsWith('guest_') || s.startsWith('viewer_') || s.startsWith('replay-')) return false;
  return true;
}

async function _getMainStageLiveCard() {
  try {
    const { getRedis } = require('../../../config/redis');
    const redis = getRedis();
    // Fetch up to 20 entries — we only need count + first few names.
    const queue = await redis.lrange(MAINSTAGE_QUEUE_KEY, 0, 19);
    const humanQueue = queue.filter(_isHumanCammer);
    if (humanQueue.length === 0) return null;
    return {
      id: 'main-stage-live',
      type: 'main_stage_live',
      participantCount: humanQueue.length,
    };
  } catch {
    // Redis unavailable or key missing — degrade gracefully, never block the feed.
    return null;
  }
}

const getFeed = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  try {
    const isAdmin = user.role === 'admin' || user.role === 'superadmin' || EntitlementAccessService.isSuperGod(user.id);
    const viewerTier = await validateTierFresh(user.id, user.tier || 'free');
    if (viewerTier !== (user.tier || 'free').toLowerCase()) req.session.user.tier = viewerTier;
    // Fetch the viewer's blocked list from DB to exclude their posts (C-08)
    const blockedRes = await dbQuery('SELECT blocked FROM users WHERE id = $1', [user.id]);
    const blockedIds = (blockedRes.rows[0]?.blocked || []).map(Number);
    // 5-tab feed dispatcher (2026-07-23). No filter param → 'all' (legacy).
    const filter = String(req.query.filter || 'all');

    // Free-tier gate: page 2+ returns nothing so the client renders the upgrade
    // card instead of serving unlimited scrolling to unauthenticated/free users.
    const isFreeUser = viewerTier === 'free';
    if (isFreeUser && req.query.cursor) {
      return res.json({ success: true, posts: [], feedLocked: true, nextCursor: null, filter });
    }

    // Run feed fetch + live-card check in parallel — the card check is a cheap
    // single Redis LRANGE and must never delay the feed response.
    const [result, liveCard] = await Promise.all([
      SocialPostService.getFeedFiltered({
        userId: user.id,
        filter,
        cursor: req.query.cursor,
        limit: req.query.limit,
        viewerTier, isAdmin, blockedIds,
        viewerGeoTags: req.viewerGeoTags || [],
      }),
      // Only inject for free-tier users; skip entirely on paginated requests
      // (cursor present) so the card doesn't re-appear on page 2+.
      (isFreeUser && !req.query.cursor) ? _getMainStageLiveCard() : Promise.resolve(null),
    ]);

    // Inject the live card at position 1 (after the first post, if any).
    if (liveCard && Array.isArray(result.posts) && result.posts.length > 0) {
      result.posts.splice(1, 0, liveCard);
    }

    // Creator geo-block: strip posts from creators whose country exclusion list
    // includes the viewer's IP country (e.g. CO block for Santino/Lex).
    // Creators with their own geo exclusions (Santino/Lex) are never filtered.
    // Fire-and-forget — empty set on error so feed is never broken.
    try {
      const blockedCreatorIds = await creatorGeoBlockService.getBlockedCreatorIds(req, req.session?.user?.id ?? null);
      if (blockedCreatorIds.size > 0 && Array.isArray(result.posts)) {
        result.posts = result.posts.filter(p => !blockedCreatorIds.has(String(p.author_id ?? p.userId ?? p.user_id)));
      }
    } catch { /* non-fatal — fail open */ }

    return res.json({ success: true, freeUserLimited: false, filter, ...result });
  } catch (err) {
    logger.error('getFeed error', err);
    return res.status(500).json({ error: 'Failed to load feed' });
  }
};

const getWall = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  try {
    const isAdmin = user.role === 'admin' || user.role === 'superadmin' || EntitlementAccessService.isSuperGod(user.id);
    const viewerTier = await validateTierFresh(user.id, user.tier || 'free');
    if (viewerTier !== (user.tier || 'free').toLowerCase()) req.session.user.tier = viewerTier;
    // Fetch the viewer's blocked list from DB to exclude their posts (C-08)
    const blockedRes = await dbQuery('SELECT blocked FROM users WHERE id = $1', [user.id]);
    const blockedIds = (blockedRes.rows[0]?.blocked || []).map(Number);
    const wallUserId = await resolveUserId(req.params.userId);
    if (!wallUserId) return res.status(404).json({ error: 'User not found' });
    const result = await SocialPostService.getWall(wallUserId, user.id, req.query.cursor, req.query.limit, viewerTier, isAdmin, blockedIds);
    if (!result.profile) return res.status(404).json({ error: 'User not found' });
    return res.json({ success: true, ...result });
  } catch (err) {
    logger.error('getWall error', err);
    return res.status(500).json({ error: 'Failed to load wall' });
  }
};

// ── Socket emission helper (CRIT-1: exclusive posts must not broadcast to all) ─

/**
 * Emit feed:new_post to the correct audience.
 * - Non-exclusive posts: broadcast to all connected clients.
 * - Exclusive posts: emit only to the post author and active subscribers of
 *   that creator, using each user's personal Socket.IO room `user:<userId>`.
 *
 * We intentionally do NOT await the DB query on the hot path — a fire-and-forget
 * Promise is sufficient because WebSocket delivery is best-effort anyway.
 */
function emitNewPost(io, post, authorId) {
  if (!io) return;

  const postTier = (post.content_tier || 'free').toLowerCase();
  const isExclusive = post.is_exclusive === true || postTier === 'prime';

  if (!isExclusive) {
    io.emit('feed:new_post', post);
    return;
  }

  // Exclusive: resolve subscribers asynchronously, then emit to each personal room
  dbQuery(
    `SELECT subscriber_id FROM creator_subscriptions
     WHERE creator_id = $1 AND status = 'active' AND expires_at > NOW()`,
    [authorId]
  ).then(({ rows }) => {
    const recipientIds = new Set(rows.map(r => String(r.subscriber_id)));
    // Always include the author so they can see their own post in real time
    recipientIds.add(String(authorId));
    for (const uid of recipientIds) {
      io.to(`user:${uid}`).emit('feed:new_post', post);
    }
  }).catch((err) => {
    logger.error('emitNewPost: failed to resolve creator subscribers', { authorId, err });
  });
}

function parseTaggedPerformerIds(raw) {
  if (!raw) return [];
  try {
    const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!Array.isArray(arr)) return [];
    return arr.slice(0, 10).map(String).filter(s => s.trim());
  } catch { return []; }
}

async function resolveTaggedPerformers(ids) {
  if (!ids.length) return [];
  const { rows } = await dbQuery(
    `SELECT id::text AS id, username,
        CASE
          WHEN photo_file_id IS NULL THEN NULL
          WHEN photo_file_id LIKE 'http%' THEN photo_file_id
          WHEN photo_file_id LIKE '/%' THEN photo_file_id
          ELSE '/uploads/avatars/' || photo_file_id
        END AS avatar_url
      FROM users WHERE id = ANY($1::text[]) AND subscription_status != 'banned' LIMIT 10`,
    [ids]
  );
  return rows;
}

// ── Create Post ───────────────────────────────────────────────────────────────

const createPost = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const { content, isExclusive, isShareable, hangoutGroupId: rawHangoutGroupId, category: rawCategory, taggedPerformerIds: rawTaggedIds, isAiGenerated } = req.body;
  if (!content || !content.trim()) return res.status(400).json({ error: 'Content required' });
  const taggedPerformerIds = parseTaggedPerformerIds(rawTaggedIds);

  const rawMeta = req.body.metadata ?? null;
  const isHypePost = rawMeta && typeof rawMeta === 'object' && (rawMeta.kind === 'community_hype' || rawMeta.kind === 'channel_promo');

  // Skip content moderation for hype posts — the source media was already vetted
  // when it was uploaded/posted; running the filter on auto-generated text containing
  // video titles or creator names causes false positives.
  if (!isHypePost) {
    const { checkOutgoingText } = require('../../../services/antiLeakageGuard');
    const senderRole = user.role || '';
    const isAdminSender = senderRole === 'admin' || senderRole === 'superadmin';
    const guard = await checkOutgoingText({
      userId: String(user.id), text: content, sourceType: 'post', isAdmin: isAdminSender,
    });
    if (!guard.ok) return res.status(guard.status).json(guard.body);
  }

  let replyToId = req.body.replyToId ? parseInt(req.body.replyToId, 10) : null;
  let repostOfId = req.body.repostOfId ? parseInt(req.body.repostOfId, 10) : null;
  if (req.body.replyToId && (!Number.isFinite(replyToId) || replyToId <= 0)) {
    return res.status(400).json({ error: 'Invalid replyToId' });
  }
  if (req.body.repostOfId && (!Number.isFinite(repostOfId) || repostOfId <= 0)) {
    return res.status(400).json({ error: 'Invalid repostOfId' });
  }
  // Self-repost block — X allows it, we don't (Carlos: keeps the feed honest).
  if (repostOfId) {
    const origAuthor = await dbQuery(
      'SELECT user_id FROM social_posts WHERE id = $1 AND is_deleted = false',
      [repostOfId]
    );
    if (!origAuthor.rows.length) {
      return res.status(404).json({ error: 'Original post not found', code: 'POST_NOT_FOUND' });
    }
    if (String(origAuthor.rows[0].user_id) === String(user.id)) {
      return res.status(400).json({ error: "You can't repost your own post", code: 'SELF_REPOST' });
    }
  }
  const maxLen = isHypePost ? 280 : (replyToId ? 500 : 5000);
  if (content.length > maxLen) return res.status(400).json({ error: `Content too long (max ${maxLen} chars)` });

  // Reply control check — enforce if replying to a post that has reply_control set
  if (replyToId) {
    const blockedControl = await SocialPostService.checkReplyControl(replyToId, user.id);
    if (blockedControl) {
      return res.status(403).json({ error: 'reply_not_allowed', control: blockedControl });
    }
  }

  try {
    // 2257 compliance gate — enforce for active creators
    if (user.creator_status === 'active') {
      const { rows: compRows } = await dbQuery(
        'SELECT identity_verified, identity_verification_required_by FROM users WHERE id = $1',
        [user.id]
      );
      if (compRows.length > 0 && !IdentityVerificationService.is2257Compliant(compRows[0])) {
        return res.status(403).json({
          success: false,
          error: 'identity_verification_required',
          message: 'Complete identity verification (18 U.S.C. § 2257) before posting content.',
        });
      }
    }

    if (replyToId) {
      const parentCheck = await dbQuery('SELECT id, user_id, reply_to_id, channel_id FROM social_posts WHERE id = $1 AND is_deleted = false', [replyToId]);
      if (!parentCheck.rows.length) return res.status(404).json({ error: 'Parent post not found' });
      // Flatten threading: if replying to a reply, reparent to the top-level post
      if (parentCheck.rows[0].reply_to_id !== null) replyToId = parentCheck.rows[0].reply_to_id;

      // Channel access gate: if the root post belongs to a channel, replier must have access
      const rootChannelId = parentCheck.rows[0].channel_id
        ?? (parentCheck.rows[0].reply_to_id
          ? (await dbQuery('SELECT channel_id FROM social_posts WHERE id = $1', [replyToId])).rows[0]?.channel_id
          : null);
      if (rootChannelId) {
        const commenterRole = user.role || '';
        const isAdminReplier = commenterRole === 'admin' || commenterRole === 'superadmin';
        if (!isAdminReplier) {
          const EntitlementAccessService = require('../../../services/entitlementAccessService');
          const decision = await EntitlementAccessService.hasResourceAccess(
            String(user.id), 'channel', String(rootChannelId)
          );
          if (!decision.allowed) return res.status(403).json({ error: 'Subscribe to comment on this content', code: decision.code });
        }
      }

      // CRIT-3: Bidirectional block check — neither party may reply if either has blocked the other
      const parentAuthorId = parentCheck.rows[0].user_id;
      if (String(parentAuthorId) !== String(user.id)) {
        const [replierBlockedByAuthor, authorBlockedByReplier] = await Promise.all([
          dbQuery(
            `SELECT 1 FROM users WHERE id = $1 AND blocked @> ARRAY[$2::text] LIMIT 1`,
            [parentAuthorId, String(user.id)]
          ),
          dbQuery(
            `SELECT 1 FROM users WHERE id = $1 AND blocked @> ARRAY[$2::text] LIMIT 1`,
            [user.id, String(parentAuthorId)]
          ),
        ]);
        if (replierBlockedByAuthor.rows.length > 0 || authorBlockedByReplier.rows.length > 0) {
          return res.status(403).json({ error: 'Cannot reply to this post', code: 'BLOCKED' });
        }
      }
    }

    // Text-only posts cannot be exclusive — requires a video ≥ 4 minutes
    if (isExclusive) return res.status(400).json({ error: 'Exclusive content must be a video of at least 4 minutes', code: 'EXCLUSIVE_VIDEO_REQUIRED' });

    const exclusive = !!isExclusive;
    const shareable = isShareable !== false;

    // Validate hangout group if provided (post scoped to a hangout feed)
    let hangoutGroupId = null;
    if (rawHangoutGroupId) {
      hangoutGroupId = parseInt(rawHangoutGroupId, 10);
      if (!Number.isFinite(hangoutGroupId) || hangoutGroupId <= 0) {
        return res.status(400).json({ error: 'Invalid hangoutGroupId' });
      }
      // Must be a member of the group
      const memberCheck = await dbQuery(
        'SELECT 1 FROM hangout_group_members WHERE group_id=$1 AND user_id=$2 AND (is_banned = false OR is_banned IS NULL)',
        [hangoutGroupId, user.id]
      );
      if (!memberCheck.rows.length) return res.status(403).json({ error: 'Must be a group member to post' });
      // Group must not be in ghost mode
      const groupCheck = await dbQuery('SELECT feed_visibility FROM hangout_groups WHERE id=$1', [hangoutGroupId]);
      if (!groupCheck.rows.length) return res.status(404).json({ error: 'Group not found' });
      if (groupCheck.rows[0].feed_visibility === 'ghost') return res.status(403).json({ error: 'This group does not have a feed' });
    }

    // Validate channel ownership if provided (only for non-reply posts)
    let channelId = null;
    if (!replyToId && req.body.channelId) {
      channelId = parseInt(req.body.channelId, 10);
      if (!Number.isFinite(channelId) || channelId <= 0) {
        return res.status(400).json({ error: 'Invalid channelId' });
      }
      const chRes = await dbQuery('SELECT creator_id, collaborators FROM creator_channels WHERE id = $1 AND is_active = true', [channelId]);
      if (!chRes.rows.length) return res.status(404).json({ error: 'Channel not found' });
      const ch = chRes.rows[0];
      const isOwner = ch.creator_id === user.id;
      const isCollaborator = Array.isArray(ch.collaborators) && ch.collaborators.includes(String(user.id));
      if (!isOwner && !isCollaborator) return res.status(403).json({ error: 'Channel not found or not yours' });
    }

    // Legacy community_hype metadata (pre-migration-347 clients): redirect to
    // the vote endpoint. Never creates a wrapper post any more.
    if (rawMeta && typeof rawMeta === 'object' && rawMeta.kind === 'community_hype') {
      const origPostId = parseInt(rawMeta.original_post_id, 10);
      if (!Number.isFinite(origPostId) || origPostId <= 0) {
        return res.status(400).json({ error: 'Invalid original_post_id' });
      }
      try {
        const result = await SocialPostService.toggleHype(origPostId, user.id);
        return res.status(201).json({ ...result, legacy: true });
      } catch (err) {
        if (err.status && err.code) {
          return res.status(err.status).json({ error: err.message, code: err.code });
        }
        throw err;
      }
    }
    let communityHypeOrig = null;

    // Auto-mirror to creator's free channel when no explicit channel was given
    if (!channelId && !replyToId && !repostOfId && !hangoutGroupId && user.creator_status === 'active') {
      channelId = await resolveCreatorChannel(user.id, false).catch(() => null);
    }
    // Guard: exclusive post from a creator with no paid channel would be orphaned
    // (visible as locked in feeds but with no channel entry for subscribers to hit)
    if (exclusive && !channelId && user.creator_status === 'active') {
      return res.status(400).json({
        error: 'Set up your paid channel before posting exclusive content.',
        code: 'NO_PAID_CHANNEL',
      });
    }

    const post = await SocialPostService.createPost(user.id, content.trim(), null, null, replyToId, repostOfId, false, exclusive, shareable, null, null, null, hangoutGroupId, null, rawCategory || null, isAiGenerated === true);

    // Assign to channel + refresh post_count atomically (single statement so a
    // partial failure can't leave counter out of sync with the post's channel_id).
    if (channelId) {
      await dbQuery(
        `WITH assign AS (
           UPDATE social_posts SET channel_id = $1 WHERE id = $2 RETURNING channel_id
         )
         UPDATE creator_channels
            SET post_count = (SELECT COUNT(*) FROM social_posts WHERE channel_id = $1 AND is_deleted = false)
          WHERE id = $1`,
        [channelId, post.id]
      );
      post.channel_id = channelId;
    }

    // Apply metadata + media for hype posts (channel_promo and community_hype)
    const rawVideoThumb = req.body.videoThumbnailUrl;
    if (rawMeta && typeof rawMeta === 'object' && rawMeta.kind === 'channel_promo') {
      await dbQuery(
        `UPDATE social_posts
            SET metadata = $1,
                media_url = COALESCE($2, media_url),
                media_type = CASE WHEN $2 IS NOT NULL THEN 'image' ELSE media_type END,
                video_thumbnail_url = COALESCE($2, video_thumbnail_url)
          WHERE id = $3`,
        [JSON.stringify(rawMeta), rawVideoThumb || null, post.id]
      );
      post.metadata = rawMeta;
      if (rawVideoThumb) {
        post.video_thumbnail_url = rawVideoThumb;
        post.media_url = rawVideoThumb;
        post.media_type = 'image';
      }
    }

    if (communityHypeOrig) {
      const orig = communityHypeOrig;
      // Hype = reference, NOT a copy. Store only the pointer in metadata;
      // media_url/type/thumbnail stay NULL on the hyper's row. Feed queries
      // hydrate `original_*` fields via sanitizePostRows at read time, so
      // deletions / exclusivity flips on the original propagate automatically
      // (fixes the "hype steals content" bug — media is never duplicated).
      const sanitizedMeta = {
        ...rawMeta,
        // original_author_id kept for legacy consumers; original_media_url
        // deliberately dropped so nothing downstream reads a stale copy.
        original_author_id: String(orig.user_id),
      };
      delete sanitizedMeta.original_media_url;
      await dbQuery(
        `UPDATE social_posts
           SET metadata = $1
         WHERE id = $2`,
        [JSON.stringify(sanitizedMeta), post.id]
      );
      post.metadata = sanitizedMeta;
      post.media_url = null;
      post.media_type = null;
      post.video_thumbnail_url = null;
    }

    if (!replyToId && !repostOfId && !exclusive && !isHypePost) {
      SocialPostService.mirrorToMastodon(content.trim(), post.id);
    }

    // Notify parent post author on reply. Suppress for super-god actors so
    // QA browsing doesn't leak a push to the target creator.
    if (replyToId && !EntitlementAccessService.isSuperGod(user.id)) {
      const parentRow = await dbQuery('SELECT user_id FROM social_posts WHERE id = $1', [replyToId]);
      const parentAuthorId = parentRow.rows[0]?.user_id;
      if (parentAuthorId) {
        const actorName = user.firstName || user.first_name || user.username;
        const replyPreview = content && content.trim().length > 60 ? content.trim().slice(0, 57) + '...' : (content || '').trim();
        NotificationEmitter.emit({
          type: 'reply', category: 'social', priority: 'normal',
          actorId: user.id, targetUserId: parentAuthorId,
          entityType: 'post', entityId: String(replyToId),
          message: replyPreview ? `${actorName} replied: "${replyPreview}"` : `${actorName} replied to your post`,
          metadata: {
            pushTitle: `${actorName} commented`,
            pushBody: replyPreview ? `"${replyPreview}"` : 'Tap to view',
            url: `/social/post/${replyToId}`,
          },
        });
      }
    }

    const [authorPhoto, taggedPerformers] = await Promise.all([
      getUserPhotoFromDb(user.id).then(p => p || user.photoUrl || null),
      resolveTaggedPerformers(taggedPerformerIds),
    ]);
    const fullPost = {
      ...post,
      author_id: user.id,
      author_username: user.username,
      author_first_name: user.firstName || user.first_name,
      author_photo: authorPhoto,
      liked_by_me: false,
      tagged_performers: taggedPerformers,
    };

    setImmediate(() => {
      mentionService.createPostMentions(post.id, user.id, content.trim()).catch(() => {});
      if (taggedPerformerIds.length) {
        mentionService.createPostTags(post.id, user.id, taggedPerformerIds).catch(() => {});
      }
      // Hashtag extraction — fire-and-forget
      SocialPostService.extractAndStoreHashtags(post.id, content.trim());
    });

    const io = req.app.get('io');
    emitNewPost(io, fullPost, user.id);

    if (!replyToId && !repostOfId && !EntitlementAccessService.isSuperGod(user.id)) {
      const authorId = user.id;
      const authorUsername = user.username || '';
      const authorDisplayName = user.firstName || user.first_name || authorUsername;
      const postContentPreview = content.trim();
      const newPostId = post.id;
      setImmediate(async () => {
        try {
          const { rows: followers } = await dbQuery(
            'SELECT follower_id FROM user_follows WHERE following_id = $1',
            [authorId]
          );
          if (!followers.length) return;
          for (const { follower_id } of followers) {
            await NotificationEmitter.emit({
              type: 'new_post',
              category: 'social',
              priority: 'normal',
              actorId: authorId,
              targetUserId: String(follower_id),
              entityType: 'post',
              entityId: String(newPostId),
              message: `${authorDisplayName || authorUsername} published a new post`,
              metadata: {
                pushTitle: `${authorDisplayName || authorUsername} posted`,
                pushBody: postContentPreview.slice(0, 80),
                url: `/c/${authorUsername}`,
              },
            });
          }
        } catch (err) {
          logger.warn('[posts] follower notification failed', { error: err.message });
        }
      });
    }

    // Bust profile cache so the new post appears immediately on the profile wall
    setImmediate(() => bustProfileCache(user.id));

    return res.json({ success: true, post: fullPost });
  } catch (err) {
    logger.error('createPost error', err);
    return res.status(500).json({ error: 'Failed to create post' });
  }
};

// ── Like ──────────────────────────────────────────────────────────────────────

const toggleLike = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const postId = parsePostId(req, res); if (!postId) return;
  try {
    const postCheck = await dbQuery('SELECT user_id FROM social_posts WHERE id = $1 AND is_deleted = false', [postId]);
    if (!postCheck.rows.length) return res.status(404).json({ error: 'Post not found' });
    const isSelfLike = String(postCheck.rows[0].user_id) === String(user.id);

    const result = await SocialPostService.toggleLike(postId, user.id);

    // Mirror likes_count to prime_videos.likes when post is linked to a Directus prime video.
    // Fire-and-forget — never block the like response on Directus.
    try {
      const { rows: pvRows } = await dbQuery(
        'SELECT directus_id, likes_count FROM social_posts WHERE id = $1 AND directus_id IS NOT NULL',
        [postId]
      );
      if (pvRows.length && pvRows[0].directus_id) {
        const directusUrl = process.env.DIRECTUS_URL || process.env.DIRECTUS_INTERNAL_URL || 'http://directus:8055';
        const token = process.env.DIRECTUS_ADMIN_TOKEN;
        if (token) {
          require('axios').patch(
            `${directusUrl}/items/prime_videos/${pvRows[0].directus_id}`,
            { likes: pvRows[0].likes_count },
            { headers: { Authorization: `Bearer ${token}` }, timeout: 5000 }
          ).catch((err) => logger.warn('prime_videos.likes sync failed', { directus_id: pvRows[0].directus_id, error: err.message }));
        }
      }
    } catch (_) { /* never block likes on sync */ }

    // Notify post author on like (skip if it's a self-like — no point pinging yourself)
    if (result.liked && !isSelfLike) {
      const postAuthorId = postCheck.rows[0].user_id;
      if (postAuthorId) {
        // Fetch post preview for rich notification
        let postPreview = '';
        try {
          const { rows: postRows } = await dbQuery('SELECT content FROM social_posts WHERE id = $1', [postId]);
          if (postRows[0]?.content) {
            postPreview = postRows[0].content.length > 60 ? postRows[0].content.slice(0, 57) + '...' : postRows[0].content;
          }
        } catch (_) {}
        const actorName = user.firstName || user.first_name || user.username;
        const bodyText = postPreview ? `${actorName} liked your post: "${postPreview}"` : `${actorName} liked your post`;
        NotificationEmitter.emit({
          type: 'like', category: 'social', priority: 'normal',
          actorId: user.id, targetUserId: postAuthorId,
          entityType: 'post', entityId: String(postId),
          message: bodyText,
          metadata: {
            pushTitle: `${actorName} liked your post`,
            pushBody: postPreview ? `"${postPreview}"` : 'Tap to view',
            url: `/social/post/${postId}`,
          },
        });
      }
    }

    return res.json(result);
  } catch (err) {
    logger.error('toggleLike error', err);
    return res.status(500).json({ error: 'Failed to toggle like' });
  }
};

// ── Hype (vote, migration 347) ───────────────────────────────────────────────

const toggleHype = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const postId = parsePostId(req, res); if (!postId) return;
  try {
    const { rows: authorRows } = await dbQuery(
      'SELECT user_id FROM social_posts WHERE id = $1 AND is_deleted = false',
      [postId]
    );
    if (!authorRows.length) return res.status(404).json({ error: 'Post not found' });
    const authorId = authorRows[0].user_id;
    const isSelfHype = String(authorId) === String(user.id);

    const result = await SocialPostService.toggleHype(postId, user.id);

    // Notify author on new hype (skip self + super-god actors — the service
    // returns superGod:true when it short-circuits).
    if (result.hyped && !result.superGod && !isSelfHype && authorId) {
      let postPreview = '';
      try {
        const { rows: postRows } = await dbQuery('SELECT content FROM social_posts WHERE id = $1', [postId]);
        if (postRows[0]?.content) {
          postPreview = postRows[0].content.length > 60 ? postRows[0].content.slice(0, 57) + '...' : postRows[0].content;
        }
      } catch (_) {}
      const actorName = user.firstName || user.first_name || user.username;
      NotificationEmitter.emit({
        type: 'hype', category: 'social', priority: 'normal',
        actorId: user.id, targetUserId: authorId,
        entityType: 'post', entityId: String(postId),
        message: postPreview
          ? `${actorName} hyped your post: "${postPreview}"`
          : `${actorName} hyped your post`,
        metadata: {
          pushTitle: `🔥 ${actorName} hyped you`,
          pushBody: postPreview ? `"${postPreview}"` : 'Tap to view',
          url: `/social/post/${postId}`,
        },
      });
    }

    return res.json(result);
  } catch (err) {
    if (err.status && err.code) {
      return res.status(err.status).json({ error: err.message, code: err.code, ...(err.data || {}) });
    }
    logger.error('toggleHype error', err);
    return res.status(500).json({ error: 'Failed to toggle hype' });
  }
};

const getHypers = async (req, res) => {
  const postId = parsePostId(req, res); if (!postId) return;
  try {
    const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 20), 50);
    const result = await SocialPostService.getHypers(postId, limit);
    return res.json(result);
  } catch (err) {
    logger.error('getHypers error', err);
    return res.status(500).json({ error: 'Failed to fetch hypers' });
  }
};

// ── Delete ────────────────────────────────────────────────────────────────────

const deletePost = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const postId = parsePostId(req, res); if (!postId) return;
  const isAdmin = user.role === 'admin' || user.role === 'superadmin';
  try {
    if (isAdmin) {
      await archivePromotedSourceForSocialPost(postId);
    }
    const deleted = await SocialPostService.deletePost(postId, user.id, isAdmin);
    if (!deleted) return res.status(404).json({ error: 'Post not found or not yours' });
    // Bust profile cache so the deleted post disappears from the profile wall
    setImmediate(() => bustProfileCache(user.id));
    return res.json({ success: true });
  } catch (err) {
    logger.error('deletePost error', err);
    return res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : 'Failed to delete post' });
  }
};

// ── Edit post ─────────────────────────────────────────────────────────────────

const editPost = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const postId = parsePostId(req, res); if (!postId) return;
  const { content, video_title, video_description, tagged_performer_ids } = req.body;
  if (!content || typeof content !== 'string' || !content.trim()) {
    return res.status(400).json({ error: 'Content is required' });
  }
  // FIX 3 (audit 2026-09-04): match createPost's 5000-char ceiling. The
  // previous 2000 cap silently truncated valid edits from users with longer
  // originals. Replies still cap at 500 in createPost — edits of replies are
  // rare and land here rather than the reply path.
  const trimmed = content.trim().slice(0, 5000);
  {
    const { checkOutgoingText } = require('../../../services/antiLeakageGuard');
    const senderRole = user.role || '';
    const isAdminSender = senderRole === 'admin' || senderRole === 'superadmin';
    const guard = await checkOutgoingText({
      userId: String(user.id), text: trimmed, sourceType: 'post', sourceRef: String(postId), isAdmin: isAdminSender,
    });
    if (!guard.ok) return res.status(guard.status).json(guard.body);
  }
  try {
    const result = await dbQuery(
      `UPDATE social_posts
       SET content = $1,
           video_title = $4::text,
           video_description = $5::text,
           updated_at = NOW()
       WHERE id = $2 AND user_id = $3 AND is_deleted = false
       RETURNING id, content, video_title, video_description`,
      [trimmed, postId, user.id,
       typeof video_title === 'string' ? video_title.trim() || null : null,
       typeof video_description === 'string' ? video_description.trim() || null : null]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Post not found or not yours' });

    if (Array.isArray(tagged_performer_ids)) {
      await dbQuery('DELETE FROM post_mentions WHERE post_id = $1 AND mention_type = $2', [postId, 'tag']);
      const validIds = tagged_performer_ids.filter(id => id && typeof id === 'string').slice(0, 10);
      if (validIds.length > 0) {
        const { createPostTags } = require('../../../services/mentionService');
        await createPostTags(postId, user.id, validIds);
      }
    }

    // FIX 3: re-parse @mentions from the edited content. Only NEW mentions
    // (not present in the prior version) get a notification. Fire-and-forget
    // to keep the edit response snappy — mirrors how createPost handles it.
    setImmediate(() => {
      const { syncPostMentions } = require('../../../services/mentionService');
      syncPostMentions(postId, user.id, trimmed).catch(() => {});
    });

    return res.json({
      success: true,
      content: result.rows[0].content,
      videoTitle: result.rows[0].video_title || null,
      videoDescription: result.rows[0].video_description || null,
    });
  } catch (err) {
    logger.error('editPost error', err);
    return res.status(500).json({ error: 'Failed to edit post' });
  }
};

// ── FIX 2: Posts tagging a specific user ──────────────────────────────────────
// GET /api/webapp/social/tagged-in/:userId — chronological desc list of posts
// where the target user is in post_mentions with mention_type IN ('mention','tag').
// Applies the same visibility gates as feed/wall.
const getTaggedIn = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  try {
    const isAdmin = user.role === 'admin' || user.role === 'superadmin' || EntitlementAccessService.isSuperGod(user.id);
    const viewerTier = await validateTierFresh(user.id, user.tier || 'free');
    if (viewerTier !== (user.tier || 'free').toLowerCase()) req.session.user.tier = viewerTier;
    const blockedRes = await dbQuery('SELECT blocked FROM users WHERE id = $1', [user.id]);
    const blockedIds = (blockedRes.rows[0]?.blocked || []).map(Number);

    const targetUserId = await resolveUserId(req.params.userId);
    if (!targetUserId) return res.status(404).json({ error: 'User not found' });

    const result = await SocialPostService.getPostsTaggingUser(
      targetUserId, user.id, req.query.cursor, req.query.limit,
      viewerTier, isAdmin, blockedIds
    );
    return res.json({ success: true, ...result });
  } catch (err) {
    logger.error('getTaggedIn error', err);
    return res.status(500).json({ error: 'Failed to load tagged posts' });
  }
};

// ── Replies ───────────────────────────────────────────────────────────────────

const getReplies = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const postId = parsePostId(req, res); if (!postId) return;
  try {
    // HIGH-02: Gate replies on PRIME-gated or exclusive parent posts
    const parentRes = await dbQuery(
      `SELECT user_id, is_exclusive, COALESCE(content_tier, 'free') as content_tier
       FROM social_posts WHERE id = $1 AND is_deleted = false`,
      [postId]
    );
    if (!parentRes.rows.length) return res.status(404).json({ error: 'Post not found' });

    const parent = parentRes.rows[0];
    const postTier = (parent.content_tier || 'free').toLowerCase();
    const isExclusiveParent = parent.is_exclusive === true || postTier === 'prime';

    if (isExclusiveParent) {
      const viewerRole = req.session?.user?.role || '';
      const isAdmin = viewerRole === 'admin' || viewerRole === 'superadmin';
      const isAuthor = String(user.id) === String(parent.user_id);

      if (!isAdmin && !isAuthor) {
        const viewerTier = await validateTierFresh(user.id, req.session?.user?.tier || 'free');
        if (viewerTier !== (req.session?.user?.tier || 'free').toLowerCase()) req.session.user.tier = viewerTier;
        if (viewerTier !== 'prime') {
          return res.status(403).json({ error: 'PRIME subscription required to view replies on this post', code: 'PRIME_REQUIRED' });
        }
      }
    }

    const result = await SocialPostService.getReplies(postId, user.id, req.query.cursor);
    return res.json({ success: true, ...result });
  } catch (err) {
    logger.error('getReplies error', err);
    return res.status(500).json({ error: 'Failed to load replies' });
  }
};

// ── Post to Mastodon ──────────────────────────────────────────────────────────

const postToMastodon = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const token = process.env.MASTODON_ACCESS_TOKEN;
  const baseUrl = process.env.MASTODON_BASE_URL || process.env.MASTODON_INSTANCE;
  if (!token || !baseUrl) return res.status(503).json({ error: 'Mastodon not configured' });
  const { status } = req.body;
  if (!status || !status.trim()) return res.status(400).json({ error: 'Status required' });
  try {
    const r = await axios.post(`${baseUrl}/api/v1/statuses`, { status: status.trim() }, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return res.json({ success: true, post: r.data });
  } catch (err) {
    logger.error('postToMastodon error', err.message);
    return res.status(500).json({ error: 'Failed to post to Mastodon' });
  }
};

// ── Create Post with Media ────────────────────────────────────────────────

const createPostWithMedia = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const { content, isExclusive, isShareable, videoTitle, videoDescription, category: rawCategory, taggedPerformerIds: rawTaggedIds, isAiGenerated } = req.body;
  const taggedPerformerIds = parseTaggedPerformerIds(rawTaggedIds);

  // Media-attached post: content may be empty (caption-less photo/video is valid).
  const hasContent = content && content.toString().trim().length > 0;
  const hasMedia = !!req.file;
  if (!hasContent && !hasMedia) return res.status(400).json({ error: 'Content or media required' });

  {
    const { checkOutgoingText } = require('../../../services/antiLeakageGuard');
    const senderRole = user.role || '';
    const isAdminSender = senderRole === 'admin' || senderRole === 'superadmin';
    if (hasContent) {
      const guard = await checkOutgoingText({
        userId: String(user.id), text: content, sourceType: 'post', isAdmin: isAdminSender,
      });
      if (!guard.ok) return res.status(guard.status).json(guard.body);
    }
    // Video title/description are persistent metadata, not a stream — keep the
    // 400-only path (no strike): the user will see the error and fix it.
    try {
      const { assertCleanText } = require('../../../services/contentModerationFilter');
      if (videoTitle) assertCleanText(videoTitle, 'video title');
      if (videoDescription) assertCleanText(videoDescription, 'video description');
    } catch (err) {
      if (err.code === 'FORBIDDEN_CONTENT') {
        return res.status(400).json({ error: err.message, code: err.code, field: err.field, categories: err.categories });
      }
      throw err;
    }
  }

  let replyToId = req.body.replyToId ? parseInt(req.body.replyToId, 10) : null;
  let repostOfId = req.body.repostOfId ? parseInt(req.body.repostOfId, 10) : null;
  if (req.body.replyToId && (!Number.isFinite(replyToId) || replyToId <= 0)) {
    return res.status(400).json({ error: 'Invalid replyToId' });
  }
  if (req.body.repostOfId && (!Number.isFinite(repostOfId) || repostOfId <= 0)) {
    return res.status(400).json({ error: 'Invalid repostOfId' });
  }

  const maxLen = replyToId ? 500 : 5000;
  if (content.toString().length > maxLen) return res.status(400).json({ error: `Content too long (max ${maxLen} chars)` });

  let mediaUrl = null;
  let mediaType = null;
  let finalFilePath = null;

  try {
    // 2257 compliance gate — enforce for active creators
    if (user.creator_status === 'active') {
      const { rows: compRows } = await dbQuery(
        'SELECT identity_verified, identity_verification_required_by FROM users WHERE id = $1',
        [user.id]
      );
      if (compRows.length > 0 && !IdentityVerificationService.is2257Compliant(compRows[0])) {
        if (req.file?.path) await fs.unlink(req.file.path).catch(() => {});
        return res.status(403).json({
          success: false,
          error: 'identity_verification_required',
          message: 'Complete identity verification (18 U.S.C. § 2257) before posting content.',
        });
      }
    }

    if (replyToId) {
      const parentCheck = await dbQuery('SELECT id, user_id, reply_to_id FROM social_posts WHERE id = $1 AND is_deleted = false', [replyToId]);
      if (!parentCheck.rows.length) return res.status(404).json({ error: 'Parent post not found' });
      // Flatten threading: if replying to a reply, reparent to the top-level post
      if (parentCheck.rows[0].reply_to_id !== null) replyToId = parentCheck.rows[0].reply_to_id;

      // CRIT-3: Bidirectional block check
      const parentAuthorId = parentCheck.rows[0].user_id;
      if (String(parentAuthorId) !== String(user.id)) {
        const replierBlockedByAuthor = await dbQuery(
          `SELECT 1 FROM users WHERE id = $1 AND blocked @> ARRAY[$2::text] LIMIT 1`,
          [parentAuthorId, String(user.id)]
        );
        const authorBlockedByReplier = await dbQuery(
          `SELECT 1 FROM users WHERE id = $1 AND blocked @> ARRAY[$2::text] LIMIT 1`,
          [user.id, String(parentAuthorId)]
        );
        if (replierBlockedByAuthor.rows.length > 0 || authorBlockedByReplier.rows.length > 0) {
          // finalFilePath is not yet set at this point — clean up the multer temp file directly
          if (req.file?.path) await fs.unlink(req.file.path).catch(() => {});
          return res.status(403).json({ error: 'Cannot reply to this post', code: 'BLOCKED' });
        }
      }
    }

    // Validate creator status, role, and follower threshold for exclusive posts.
    // Admins bypass the gate so they can test the feature without creator setup.
    if (isExclusive === 'true' || isExclusive === true) {
      const isAdminUser = user.role === 'admin' || user.role === 'superadmin';
      if (!isAdminUser) {
        const creatorCheck = await dbQuery(
          'SELECT creator_status, creator_role, followers_count FROM users WHERE id = $1',
          [user.id]
        );
        const row = creatorCheck.rows[0] || {};
        if (row.creator_status !== 'active') {
          return res.status(403).json({ error: 'Only active creators can post exclusive content' });
        }
        if (row.creator_role !== 'creator' && row.creator_role !== 'both') {
          return res.status(403).json({
            success: false,
            error: 'Exclusive paid content requires the Creator role. Performer-only accounts cannot publish exclusive posts.',
            code: 'CREATOR_ROLE_REQUIRED',
          });
        }
        if ((row.followers_count ?? 0) < 10) {
          return res.status(403).json({
            success: false,
            error: 'Reach 10 followers on your free profile to unlock exclusive content.',
            code: 'creator_ice_tier',
          });
        }
      }
    }

    if (req.file) {
      const tempPath = req.file.path; // disk storage path (may be undefined for memory storage)
      const hasBuffer = !!req.file.buffer;

      // __dirname = /app/apps/backend/bot/api/controllers
      // 5 levels up reaches /app (monorepo root), then /public
      const uploadDir = path.join(__dirname, '../../../../../public/uploads/posts');
      await fs.mkdir(uploadDir, { recursive: true });

      // --- MAGIC BYTE VALIDATION ---
      // Only read first 4100 bytes for magic byte detection (avoid loading GB files into memory)
      const MAGIC_TO_MEDIA_TYPE = {
        'image/jpeg': 'image',
        'image/png':  'image',
        'image/webp': 'image',
        'image/gif':  'image',
        'image/heic': 'image',
        'image/heif': 'image',
        'image/avif': 'image',
        'image/tiff': 'image',
        'image/bmp':  'image',
        'video/mp4':  'video',
        'video/webm': 'video',
        'video/quicktime': 'video',
        'video/3gpp': 'video',
        'video/hevc': 'video',
      };

      let headerBytes;
      if (hasBuffer) {
        headerBytes = req.file.buffer.length > 4100 ? req.file.buffer.subarray(0, 4100) : req.file.buffer;
      } else {
        // Disk storage: read only first 4100 bytes
        const fh = await fs.open(tempPath, 'r');
        headerBytes = Buffer.alloc(4100);
        const { bytesRead } = await fh.read(headerBytes, 0, 4100, 0);
        await fh.close();
        headerBytes = headerBytes.subarray(0, bytesRead);
      }

      const detected = await FileType.fromBuffer(headerBytes);
      const detectedMime = detected?.mime;
      mediaType = MAGIC_TO_MEDIA_TYPE[detectedMime] || null;

      if (!mediaType) {
        logger.warn('socialController: rejected post media — magic bytes do not match allowed types', {
          userId: user.id,
          claimedMime: req.file.mimetype,
          detectedMime: detectedMime || 'unknown',
        });
        if (tempPath) await fs.unlink(tempPath).catch(() => {});
        return res.status(400).json({ error: 'Only image (jpg/png/webp/gif/heic/hevc/avif/tiff/bmp) or video (mp4/webm/mov/3gp) files are allowed' });
      }

      if (mediaType === 'image') {
        const imgBuffer = hasBuffer ? req.file.buffer : await fs.readFile(tempPath);
        let filename, filePath;
        if (detectedMime === 'image/gif') {
          // GIF: save as-is to preserve animation
          filename = `img-${user.id}-${Date.now()}.gif`;
          filePath = path.join(uploadDir, filename);
          await fs.writeFile(filePath, imgBuffer);
        } else {
          filename = `img-${user.id}-${Date.now()}.webp`;
          filePath = path.join(uploadDir, filename);
          let processedBuf;
          try {
            processedBuf = await sharp(imgBuffer, { failOn: 'none' })
              .rotate()
              .withMetadata(false)
              .resize(800, 800, { fit: 'inside', withoutEnlargement: true })
              .webp({ quality: 70, progressive: true })
              .toBuffer();
          } catch (sharpErr) {
            if (tempPath) await fs.unlink(tempPath).catch(() => {});
            return res.status(400).json({ error: 'Unable to process image — file appears corrupt or unsupported' });
          }
          const finalImgBuf = user.creator_status === 'active'
            ? await require('../../../services/watermarkService').applyImageWatermark(processedBuf, user.username)
            : processedBuf;
          await fs.writeFile(filePath, finalImgBuf);
        }
        if (tempPath) await fs.unlink(tempPath).catch(() => {});
        finalFilePath = filePath;
        mediaUrl = `/uploads/posts/${filename}`;
      } else {
        const VIDEO_EXT = { 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/3gpp': '3gp', 'video/hevc': 'mp4' };
        const ext = VIDEO_EXT[detectedMime] || 'mp4';
        const filename = `vid-${user.id}-${Date.now()}.${ext}`;
        const filePath = path.join(uploadDir, filename);
        if (tempPath) {
          // Move disk temp file to final destination (no memory copy needed)
          const fsSync = require('fs');
          try { fsSync.renameSync(tempPath, filePath); } catch {
            // Cross-device rename fallback: copy + delete
            await fs.copyFile(tempPath, filePath);
            await fs.unlink(tempPath).catch(() => {});
          }
        } else {
          await fs.writeFile(filePath, req.file.buffer);
        }
        finalFilePath = filePath;
        mediaUrl = `/uploads/posts/${filename}`;
      }
    }

    // Apply watermark for creator uploads
    if (user.creator_status === 'active' && finalFilePath && mediaType === 'video') {
      const { applyVideoWatermark } = require('../../../services/watermarkService');
      const base = path.basename(finalFilePath, path.extname(finalFilePath));
      const ext = path.extname(finalFilePath);
      const wmPath = path.join(path.dirname(finalFilePath), `${base}-wm${ext}`);
      try {
        await applyVideoWatermark(finalFilePath, wmPath, user.username);
        await fs.unlink(finalFilePath).catch(() => {});
        finalFilePath = wmPath;
        mediaUrl = `/uploads/posts/${path.basename(wmPath)}`;
      } catch (err) {
        logger.warn('socialController: video watermark failed, using original', { userId: user.id, error: err.message });
        await fs.unlink(wmPath).catch(() => {});
      }
    }

    // Extract video thumbnail if we have a video
    let videoThumbnailUrl = null;
    if (mediaType === 'video' && finalFilePath) {
      const thumbFilename = `thumb-${path.basename(finalFilePath, path.extname(finalFilePath))}.jpg`;
      const thumbPath = path.join(path.dirname(finalFilePath), thumbFilename);
      const ok = await extractVideoThumbnail(finalFilePath, thumbPath);
      if (ok) videoThumbnailUrl = `/uploads/posts/${thumbFilename}`;
    }

    // Exclusive gate: exclusive posts must contain a video ≥ 4 minutes.
    // Prior to 2026-07-23 this was a soft warning that a cron reconciled later
    // — meaning users could publish 30s "exclusive" videos and only find out
    // hours later that their post was demoted. Enforced at upload now.
    if (isExclusive === 'true' || isExclusive === true) {
      if (mediaType !== 'video') {
        if (finalFilePath) await fs.unlink(finalFilePath).catch(() => {});
        return res.status(400).json({ error: 'Exclusive content must be a video', code: 'EXCLUSIVE_VIDEO_REQUIRED' });
      }
      const durationSecs = await getVideoDurationSecs(finalFilePath);
      if (!Number.isFinite(durationSecs) || durationSecs < 240) {
        if (finalFilePath) await fs.unlink(finalFilePath).catch(() => {});
        logger.info('Exclusive video rejected: shorter than 4-minute minimum', {
          userId: user.id, durationSecs,
        });
        return res.status(400).json({
          error: 'Exclusive videos must be at least 4 minutes long.',
          code: 'EXCLUSIVE_MIN_DURATION',
          minDurationSecs: 240,
          durationSecs: Number.isFinite(durationSecs) ? Math.round(durationSecs) : null,
        });
      }
    }

    const exclusive = isExclusive === 'true' || isExclusive === true;
    const shareable = isShareable !== 'false' && isShareable !== false;
    const vTitle = (mediaType === 'video' && videoTitle) ? videoTitle.toString().trim().slice(0, 150) : null;
    const vDesc = (mediaType === 'video' && videoDescription) ? videoDescription.toString().trim().slice(0, 2000) : null;

    // Validate hangout group if provided
    let hangoutGroupId = null;
    if (req.body.hangoutGroupId) {
      hangoutGroupId = parseInt(req.body.hangoutGroupId, 10);
      if (!Number.isFinite(hangoutGroupId) || hangoutGroupId <= 0) {
        if (finalFilePath) await fs.unlink(finalFilePath).catch(() => {});
        return res.status(400).json({ error: 'Invalid hangoutGroupId' });
      }
      const memberCheck = await dbQuery(
        'SELECT 1 FROM hangout_group_members WHERE group_id=$1 AND user_id=$2 AND (is_banned = false OR is_banned IS NULL)',
        [hangoutGroupId, user.id]
      );
      if (!memberCheck.rows.length) {
        if (finalFilePath) await fs.unlink(finalFilePath).catch(() => {});
        return res.status(403).json({ error: 'Must be a group member to post' });
      }
      const groupCheck = await dbQuery('SELECT feed_visibility FROM hangout_groups WHERE id=$1', [hangoutGroupId]);
      if (!groupCheck.rows.length) {
        if (finalFilePath) await fs.unlink(finalFilePath).catch(() => {});
        return res.status(404).json({ error: 'Group not found' });
      }
      if (groupCheck.rows[0].feed_visibility === 'ghost') {
        if (finalFilePath) await fs.unlink(finalFilePath).catch(() => {});
        return res.status(403).json({ error: 'This group does not have a feed' });
      }
    }

    // Validate channel ownership if provided (only for non-reply posts)
    let channelId = null;
    if (!replyToId && req.body.channelId) {
      channelId = parseInt(req.body.channelId, 10);
      if (!Number.isFinite(channelId) || channelId <= 0) {
        if (finalFilePath) await fs.unlink(finalFilePath).catch(() => {});
        return res.status(400).json({ error: 'Invalid channelId' });
      }
      const chRes = await dbQuery('SELECT creator_id, collaborators FROM creator_channels WHERE id = $1 AND is_active = true', [channelId]);
      if (!chRes.rows.length) {
        if (finalFilePath) await fs.unlink(finalFilePath).catch(() => {});
        return res.status(404).json({ error: 'Channel not found' });
      }
      const ch = chRes.rows[0];
      const isOwner = ch.creator_id === user.id;
      const isCollaborator = Array.isArray(ch.collaborators) && ch.collaborators.includes(String(user.id));
      if (!isOwner && !isCollaborator) {
        if (finalFilePath) await fs.unlink(finalFilePath).catch(() => {});
        return res.status(403).json({ error: 'Channel not found or not yours' });
      }
    }

    // Auto-mirror to creator's free or subscription channel when no explicit channel was given
    if (!channelId && !replyToId && !repostOfId && !hangoutGroupId && user.creator_status === 'active') {
      channelId = await resolveCreatorChannel(user.id, exclusive).catch(() => null);
    }
    // Guard: exclusive without a paid channel would orphan the post
    if (exclusive && !channelId && user.creator_status === 'active') {
      if (finalFilePath) await fs.unlink(finalFilePath).catch(() => {});
      return res.status(400).json({
        error: 'Set up your paid channel before posting exclusive content.',
        code: 'NO_PAID_CHANNEL',
      });
    }

    // Upload to R2 if configured — mirror of the bulkCreateVideos path.
    // Non-fatal: disk copy remains as fallback (video guard checks R2 first
    // via tryR2Redirect in routes.js, falls through to express.static on miss).
    if (finalFilePath && mediaType === 'video') {
      try {
        const objectStorage = require('../../../services/objectStorageService');
        if (objectStorage.isConfigured()) {
          const vidKey = 'posts/' + path.basename(finalFilePath);
          const vidExt = path.extname(finalFilePath).slice(1).toLowerCase();
          const vidMime = vidExt === 'webm' ? 'video/webm'
            : vidExt === 'mov' ? 'video/quicktime'
            : vidExt === '3gp' ? 'video/3gpp'
            : 'video/mp4';
          await objectStorage.uploadFile(finalFilePath, vidKey, vidMime);
          logger.info('Video uploaded to object storage', { userId: user.id, key: vidKey });
          if (videoThumbnailUrl) {
            const thumbAbs = path.join(path.dirname(finalFilePath), path.basename(videoThumbnailUrl));
            try {
              await objectStorage.uploadFile(thumbAbs, 'posts/' + path.basename(videoThumbnailUrl), 'image/jpeg');
            } catch (thumbErr) {
              logger.warn('Thumbnail R2 upload failed (non-fatal)', { error: thumbErr.message });
            }
          }
        }
      } catch (r2Err) {
        logger.error('Object storage upload failed — disk copy retained', {
          userId: user.id, filename: path.basename(finalFilePath), error: r2Err.message,
        });
      }
    }

    const post = await SocialPostService.createPost(
      user.id, content.toString().trim(), mediaUrl, mediaType, replyToId, repostOfId, false, exclusive, shareable, videoThumbnailUrl, vTitle, vDesc, hangoutGroupId, null, rawCategory || null, isAiGenerated === true
    );

    // Assign to channel + refresh post_count atomically (see notes above).
    if (channelId) {
      await dbQuery(
        `WITH assign AS (
           UPDATE social_posts SET channel_id = $1 WHERE id = $2 RETURNING channel_id
         )
         UPDATE creator_channels
            SET post_count = (SELECT COUNT(*) FROM social_posts WHERE channel_id = $1 AND is_deleted = false)
          WHERE id = $1`,
        [channelId, post.id]
      );
      post.channel_id = channelId;
    }

    // Pre-publication review (card-network rules): media posts from active
    // creators stay hidden (is_deleted) until a moderator approves them.
    const heldForReview = !!mediaUrl && ContentReviewService.requiresReview(user);
    if (heldForReview) await ContentReviewService.holdSocialPost(post.id, user.id);

    if (!replyToId && !repostOfId && !exclusive && !heldForReview) {
      SocialPostService.mirrorToMastodon(content.toString().trim(), post.id);
    }

    // Notify parent post author on reply. Suppress for super-god actors.
    if (replyToId && !EntitlementAccessService.isSuperGod(user.id)) {
      const parentRow = await dbQuery('SELECT user_id FROM social_posts WHERE id = $1', [replyToId]);
      const parentAuthorId = parentRow.rows[0]?.user_id;
      if (parentAuthorId) {
        const actorName = user.firstName || user.first_name || user.username;
        const replyRawContent = content ? content.toString() : '';
        const replyPreview = replyRawContent.trim().length > 60 ? replyRawContent.trim().slice(0, 57) + '...' : replyRawContent.trim();
        NotificationEmitter.emit({
          type: 'reply', category: 'social', priority: 'normal',
          actorId: user.id, targetUserId: parentAuthorId,
          entityType: 'post', entityId: String(replyToId),
          message: replyPreview ? `${actorName} replied: "${replyPreview}"` : `${actorName} replied to your post`,
          metadata: {
            pushTitle: `${actorName} commented`,
            pushBody: replyPreview ? `"${replyPreview}"` : 'Tap to view',
            url: `/social/post/${replyToId}`,
          },
        });
      }
    }

    const [authorPhoto, taggedPerformers] = await Promise.all([
      getUserPhotoFromDb(user.id).then(p => p || user.photoUrl || null),
      resolveTaggedPerformers(taggedPerformerIds),
    ]);
    const fullPost = {
      ...post,
      author_id: user.id,
      author_username: user.username,
      author_first_name: user.firstName || user.first_name,
      author_photo: authorPhoto,
      liked_by_me: false,
      tagged_performers: taggedPerformers,
    };

    setImmediate(() => {
      if (content && !heldForReview) mentionService.createPostMentions(post.id, user.id, content.toString().trim()).catch(() => {});
      if (taggedPerformerIds.length && !heldForReview) {
        mentionService.createPostTags(post.id, user.id, taggedPerformerIds).catch(() => {});
      }
      // Hashtag extraction — fire-and-forget
      if (content) SocialPostService.extractAndStoreHashtags(post.id, content.toString().trim());
    });

    const io = req.app.get('io');
    if (!heldForReview) emitNewPost(io, fullPost, user.id);

    // Bust profile cache so the new media post appears immediately on the profile wall
    setImmediate(() => bustProfileCache(user.id));

    return res.json({ success: true, post: fullPost, pendingReview: heldForReview });
  } catch (err) {
    logger.error('createPostWithMedia error', err);
    // Clean up both the multer temp file (in case sharp/watermark/thumb crashed
    // before we renamed it to finalFilePath) AND the processed output. Both
    // unlinks are idempotent — a missing file is not an error.
    if (req.file?.path) await fs.unlink(req.file.path).catch(() => {});
    if (finalFilePath) await fs.unlink(finalFilePath).catch(() => {});
    return res.status(500).json({ error: 'Failed to create post' });
  }
};

// ── Create Post with Multi-Media (up to 4 images) ────────────────────────────

const MAGIC_TO_MEDIA_TYPE = {
  'image/jpeg': 'image',
  'image/png':  'image',
  'image/webp': 'image',
  'image/gif':  'image',
  'image/heic': 'image',
  'image/heif': 'image',
  'image/avif': 'image',
  'image/tiff': 'image',
  'image/bmp':  'image',
  'video/mp4':  'video',
  'video/webm': 'video',
  'video/quicktime': 'video',
  'video/3gpp': 'video',
  'video/hevc': 'video',
};

const VIDEO_EXT_MAP = { 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/3gpp': '3gp', 'video/hevc': 'mp4' };

const createPostWithMultiMedia = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const { content, isExclusive, isShareable, category: rawCategory, taggedPerformerIds: rawTaggedIds, isAiGenerated } = req.body;
  const taggedPerformerIds = parseTaggedPerformerIds(rawTaggedIds);

  // Media-attached post: content may be empty (caption-less multi-photo post is valid).
  const hasContent = content && content.toString().trim().length > 0;
  const hasMedia = Array.isArray(req.files) && req.files.length > 0;
  if (!hasContent && !hasMedia) return res.status(400).json({ error: 'Content or media required' });

  if (hasContent) {
    const { checkOutgoingText } = require('../../../services/antiLeakageGuard');
    const senderRole = user.role || '';
    const isAdminSender = senderRole === 'admin' || senderRole === 'superadmin';
    const guard = await checkOutgoingText({
      userId: String(user.id), text: content, sourceType: 'post', isAdmin: isAdminSender,
    });
    if (!guard.ok) return res.status(guard.status).json(guard.body);
  }

  let replyToId = req.body.replyToId ? parseInt(req.body.replyToId, 10) : null;
  let repostOfId = req.body.repostOfId ? parseInt(req.body.repostOfId, 10) : null;
  if (req.body.replyToId && (!Number.isFinite(replyToId) || replyToId <= 0)) {
    return res.status(400).json({ error: 'Invalid replyToId' });
  }
  if (req.body.repostOfId && (!Number.isFinite(repostOfId) || repostOfId <= 0)) {
    return res.status(400).json({ error: 'Invalid repostOfId' });
  }

  const maxLen = replyToId ? 500 : 5000;
  if (content.toString().length > maxLen) return res.status(400).json({ error: `Content too long (max ${maxLen} chars)` });

  const files = req.files || [];
  if (files.length === 0) return res.status(400).json({ error: 'At least one media file required' });
  if (files.length > 4) return res.status(400).json({ error: 'Maximum 4 files per post' });

  const writtenFilePaths = [];

  try {
    // 2257 compliance gate — enforce for active creators
    if (user.creator_status === 'active') {
      const { rows: compRows } = await dbQuery(
        'SELECT identity_verified, identity_verification_required_by FROM users WHERE id = $1',
        [user.id]
      );
      if (compRows.length > 0 && !IdentityVerificationService.is2257Compliant(compRows[0])) {
        for (const f of files) await fs.unlink(f.path).catch(() => {});
        return res.status(403).json({
          success: false,
          error: 'identity_verification_required',
          message: 'Complete identity verification (18 U.S.C. § 2257) before posting content.',
        });
      }
    }

    if (replyToId) {
      const parentCheck = await dbQuery('SELECT id, user_id, reply_to_id FROM social_posts WHERE id = $1 AND is_deleted = false', [replyToId]);
      if (!parentCheck.rows.length) return res.status(404).json({ error: 'Parent post not found' });
      // Flatten threading: if replying to a reply, reparent to the top-level post
      if (parentCheck.rows[0].reply_to_id !== null) replyToId = parentCheck.rows[0].reply_to_id;

      // CRIT-3: Bidirectional block check
      const parentAuthorId = parentCheck.rows[0].user_id;
      if (String(parentAuthorId) !== String(user.id)) {
        const [replierBlockedByAuthor, authorBlockedByReplier] = await Promise.all([
          dbQuery(
            `SELECT 1 FROM users WHERE id = $1 AND blocked @> ARRAY[$2::text] LIMIT 1`,
            [parentAuthorId, String(user.id)]
          ),
          dbQuery(
            `SELECT 1 FROM users WHERE id = $1 AND blocked @> ARRAY[$2::text] LIMIT 1`,
            [user.id, String(parentAuthorId)]
          ),
        ]);
        if (replierBlockedByAuthor.rows.length > 0 || authorBlockedByReplier.rows.length > 0) {
          await Promise.all(writtenFilePaths.map(p => fs.unlink(p).catch(() => {})));
          return res.status(403).json({ error: 'Cannot reply to this post', code: 'BLOCKED' });
        }
      }
    }

    if (isExclusive === 'true' || isExclusive === true) {
      const isAdminUser = user.role === 'admin' || user.role === 'superadmin';
      if (!isAdminUser) {
        const creatorCheck = await dbQuery(
          'SELECT creator_status, creator_role, followers_count FROM users WHERE id = $1',
          [user.id]
        );
        const row = creatorCheck.rows[0] || {};
        if (row.creator_status !== 'active') {
          return res.status(403).json({ error: 'Only active creators can post exclusive content' });
        }
        if (row.creator_role !== 'creator' && row.creator_role !== 'both') {
          return res.status(403).json({
            success: false,
            error: 'Exclusive paid content requires the Creator role. Performer-only accounts cannot publish exclusive posts.',
            code: 'CREATOR_ROLE_REQUIRED',
          });
        }
        if ((row.followers_count ?? 0) < 10) {
          return res.status(403).json({
            success: false,
            error: 'Reach 10 followers on your free profile to unlock exclusive content.',
            code: 'creator_ice_tier',
          });
        }
      }
    }

    const uploadDir = path.join(__dirname, '../../../../../public/uploads/posts');
    await fs.mkdir(uploadDir, { recursive: true });

    const mediaItems = [];
    const timestamp = Date.now();

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const hasBuffer = !!file.buffer;
      const fileTempPath = file.path;

      // Read only header bytes for magic detection (avoid loading large videos into memory)
      let headerBytes;
      if (hasBuffer) {
        headerBytes = file.buffer.length > 4100 ? file.buffer.subarray(0, 4100) : file.buffer;
      } else {
        const fh = await fs.open(fileTempPath, 'r');
        headerBytes = Buffer.alloc(4100);
        const { bytesRead } = await fh.read(headerBytes, 0, 4100, 0);
        await fh.close();
        headerBytes = headerBytes.subarray(0, bytesRead);
      }

      const detected = await FileType.fromBuffer(headerBytes);
      const detectedMime = detected?.mime;
      const mediaType = MAGIC_TO_MEDIA_TYPE[detectedMime] || null;

      if (!mediaType) {
        logger.warn('createPostWithMultiMedia: rejected file — magic bytes do not match allowed types', {
          userId: user.id,
          fileIndex: i,
          claimedMime: file.mimetype,
          detectedMime: detectedMime || 'unknown',
        });
        if (fileTempPath) await fs.unlink(fileTempPath).catch(() => {});
        continue;
      }

      if (mediaType === 'image') {
        const imgBuffer = hasBuffer ? file.buffer : await fs.readFile(fileTempPath);
        let filename, destPath;
        if (detectedMime === 'image/gif') {
          // GIF: save as-is to preserve animation
          filename = `img-${user.id}-${timestamp}-${i}.gif`;
          destPath = path.join(uploadDir, filename);
          await fs.writeFile(destPath, imgBuffer);
        } else {
          filename = `img-${user.id}-${timestamp}-${i}.webp`;
          destPath = path.join(uploadDir, filename);
          let processedBuf;
          try {
            processedBuf = await sharp(imgBuffer, { failOn: 'none' })
              .rotate()
              .withMetadata(false)
              .resize(800, 800, { fit: 'inside', withoutEnlargement: true })
              .webp({ quality: 70, progressive: true })
              .toBuffer();
          } catch (sharpErr) {
            if (fileTempPath) await fs.unlink(fileTempPath).catch(() => {});
            return res.status(400).json({ error: `Unable to process image (file ${i + 1}) — appears corrupt or unsupported` });
          }
          const finalImgBuf = user.creator_status === 'active'
            ? await require('../../../services/watermarkService').applyImageWatermark(processedBuf, user.username)
            : processedBuf;
          await fs.writeFile(destPath, finalImgBuf);
        }
        if (fileTempPath) await fs.unlink(fileTempPath).catch(() => {});
        writtenFilePaths.push(destPath);
        mediaItems.push({ url: `/uploads/posts/${filename}`, type: 'image' });
      } else {
        const ext = VIDEO_EXT_MAP[detectedMime] || 'mp4';
        const filename = `vid-${user.id}-${timestamp}-${i}.${ext}`;
        let destPath = path.join(uploadDir, filename);
        if (fileTempPath) {
          const fsSync = require('fs');
          try { fsSync.renameSync(fileTempPath, destPath); } catch {
            await fs.copyFile(fileTempPath, destPath);
            await fs.unlink(fileTempPath).catch(() => {});
          }
        } else {
          await fs.writeFile(destPath, file.buffer);
        }

        // Apply watermark for creator uploads
        if (user.creator_status === 'active') {
          const { applyVideoWatermark } = require('../../../services/watermarkService');
          const base = path.basename(destPath, path.extname(destPath));
          const wmPath = path.join(uploadDir, `${base}-wm.${ext}`);
          try {
            await applyVideoWatermark(destPath, wmPath, user.username);
            await fs.unlink(destPath).catch(() => {});
            destPath = wmPath;
          } catch (err) {
            logger.warn('createPostWithMultiMedia: video watermark failed, using original', { userId: user.id, error: err.message });
            await fs.unlink(wmPath).catch(() => {});
          }
        }

        writtenFilePaths.push(destPath);
        const videoUrl = `/uploads/posts/${path.basename(destPath)}`;
        const thumbFilename = `thumb-${path.basename(destPath, path.extname(destPath))}.jpg`;
        const thumbPath = path.join(uploadDir, thumbFilename);
        const thumbOk = await extractVideoThumbnail(destPath, thumbPath);
        mediaItems.push({ url: videoUrl, type: 'video', thumbUrl: thumbOk ? `/uploads/posts/${thumbFilename}` : null, _localPath: destPath });
      }
    }

    if (mediaItems.length === 0) {
      return res.status(400).json({ error: 'No valid media files could be processed' });
    }

    // Exclusive gate: exclusive posts must contain at least one video (any duration).
    // 4-minute rule is now a soft suggestion — enforced by the compliance cron, not by upload.
    if (isExclusive === 'true' || isExclusive === true) {
      const videoItems = mediaItems.filter(m => m.type === 'video');
      if (videoItems.length === 0) {
        await Promise.all(writtenFilePaths.map(p => fs.unlink(p).catch(() => {})));
        return res.status(400).json({ error: 'Exclusive content must include a video', code: 'EXCLUSIVE_VIDEO_REQUIRED' });
      }
      const durations = await Promise.all(videoItems.map(v => getVideoDurationSecs(v._localPath)));
      const maxDuration = Math.max(...durations);
      if (maxDuration < 240) {
        logger.info('Exclusive video shorter than 4-minute suggestion', { userId: user.id, maxDurationSecs: maxDuration });
      }
    }

    const exclusive = isExclusive === 'true' || isExclusive === true;
    const shareable = isShareable !== 'false' && isShareable !== false;
    const contentTier = exclusive ? 'PRIME' : 'free';

    // Validate channel ownership if provided (only for non-reply posts)
    let channelId = null;
    if (!replyToId && req.body.channelId) {
      channelId = parseInt(req.body.channelId, 10);
      if (!Number.isFinite(channelId) || channelId <= 0) {
        await Promise.all(writtenFilePaths.map(p => fs.unlink(p).catch(() => {})));
        return res.status(400).json({ error: 'Invalid channelId' });
      }
      const chRes = await dbQuery('SELECT creator_id, collaborators FROM creator_channels WHERE id = $1 AND is_active = true', [channelId]);
      if (!chRes.rows.length) {
        await Promise.all(writtenFilePaths.map(p => fs.unlink(p).catch(() => {})));
        return res.status(404).json({ error: 'Channel not found' });
      }
      const ch = chRes.rows[0];
      const isOwner = ch.creator_id === user.id;
      const isCollaborator = Array.isArray(ch.collaborators) && ch.collaborators.includes(String(user.id));
      if (!isOwner && !isCollaborator) {
        await Promise.all(writtenFilePaths.map(p => fs.unlink(p).catch(() => {})));
        return res.status(403).json({ error: 'Channel not found or not yours' });
      }
    }

    const VALID_CATS = new Set(['fun', 'wellness', 'adult', 'community', 'social', 'media']);
    const resolvedCategory = (rawCategory && VALID_CATS.has(rawCategory))
      ? rawCategory
      : SocialPostService._classifyByKeywords(content ? content.toString() : '');

    // Auto-mirror to creator's free or subscription channel when no explicit channel was given
    if (!channelId && !replyToId && !repostOfId && user.creator_status === 'active') {
      channelId = await resolveCreatorChannel(user.id, exclusive).catch(() => null);
    }
    // Guard: exclusive without a paid channel would orphan the post
    if (exclusive && !channelId && user.creator_status === 'active') {
      // Clean up any staged files before rejecting
      for (const item of mediaItems) {
        const p = item?.url && path.join(uploadDir, path.basename(item.url));
        if (p) await fs.unlink(p).catch(() => {});
      }
      return res.status(400).json({
        error: 'Set up your paid channel before posting exclusive content.',
        code: 'NO_PAID_CHANNEL',
      });
    }

    const result = await dbQuery(
      `INSERT INTO social_posts
         (user_id, content, media_url, media_type, media_urls, reply_to_id, repost_of_id,
          is_wof, is_exclusive, is_shareable, content_tier, channel_id, category, is_ai_generated)
       VALUES ($1, $2, $3, $4, $5, $6, $7, false, $8, $9, $10, $11, $12, $13)
       RETURNING id, content, media_url, media_type, media_urls, video_thumbnail_url,
                 reply_to_id, repost_of_id, channel_id,
                 likes_count, reposts_count, replies_count, is_wof, is_exclusive, is_shareable, content_tier, created_at, category, is_ai_generated`,
      [
        user.id,
        content.toString().trim(),
        mediaItems[0].url,
        mediaItems[0].type,
        JSON.stringify(mediaItems),
        replyToId || null,
        repostOfId || null,
        exclusive,
        shareable,
        contentTier,
        channelId || null,
        resolvedCategory,
        isAiGenerated === true || isAiGenerated === 'true',
      ]
    );

    const post = result.rows[0];

    // Pre-publication review (card-network rules): media posts from active
    // creators stay hidden (is_deleted) until a moderator approves them.
    const heldForReview = ContentReviewService.requiresReview(user);
    if (heldForReview) await ContentReviewService.holdSocialPost(post.id, user.id);

    // Set video_thumbnail_url from the first video item that has a thumbnail
    const firstVideoThumb = mediaItems.find(m => m.type === 'video' && m.thumbUrl)?.thumbUrl || null;
    if (firstVideoThumb) {
      await dbQuery('UPDATE social_posts SET video_thumbnail_url = $1 WHERE id = $2', [firstVideoThumb, post.id]);
      post.video_thumbnail_url = firstVideoThumb;
    }

    // Super-god actor: reply/repost counter bumps are now gated inside
    // SocialPostService.createPost (single choke point). We only need the
    // flag here to suppress the reply notification below.
    const actorIsSuperGod = EntitlementAccessService.isSuperGod(user.id);

    // Update channel post_count after insert
    if (channelId) {
      await dbQuery('UPDATE creator_channels SET post_count = (SELECT COUNT(*) FROM social_posts WHERE channel_id = $1 AND is_deleted = false) WHERE id = $1', [channelId]);
    }

    if (!replyToId && !repostOfId && !exclusive && !heldForReview) {
      SocialPostService.mirrorToMastodon(content.toString().trim(), post.id);
    }

    // Suppress the reply notification for super-god actors — the whole point
    // of god-mode is invisible browsing; a push saying "Carlos replied" leaks
    // the QA visit to the target creator.
    if (replyToId && !actorIsSuperGod) {
      const parentRow = await dbQuery('SELECT user_id FROM social_posts WHERE id = $1', [replyToId]);
      const parentAuthorId = parentRow.rows[0]?.user_id;
      if (parentAuthorId) {
        const actorName = user.firstName || user.first_name || user.username;
        const replyRawContent = content ? content.toString() : '';
        const replyPreview = replyRawContent.trim().length > 60 ? replyRawContent.trim().slice(0, 57) + '...' : replyRawContent.trim();
        NotificationEmitter.emit({
          type: 'reply', category: 'social', priority: 'normal',
          actorId: user.id, targetUserId: parentAuthorId,
          entityType: 'post', entityId: String(replyToId),
          message: replyPreview ? `${actorName} replied: "${replyPreview}"` : `${actorName} replied to your post`,
          metadata: {
            pushTitle: `${actorName} commented`,
            pushBody: replyPreview ? `"${replyPreview}"` : 'Tap to view',
            url: `/social/post/${replyToId}`,
          },
        });
      }
    }

    const [authorPhoto, taggedPerformers] = await Promise.all([
      getUserPhotoFromDb(user.id).then(p => p || user.photoUrl || null),
      resolveTaggedPerformers(taggedPerformerIds),
    ]);
    const fullPost = {
      ...post,
      media_urls: mediaItems,
      author_id: user.id,
      author_username: user.username,
      author_first_name: user.firstName || user.first_name,
      author_photo: authorPhoto,
      liked_by_me: false,
      tagged_performers: taggedPerformers,
    };

    setImmediate(() => {
      if (content && !heldForReview) mentionService.createPostMentions(post.id, user.id, content.toString().trim()).catch(() => {});
      if (taggedPerformerIds.length && !heldForReview) {
        mentionService.createPostTags(post.id, user.id, taggedPerformerIds).catch(() => {});
      }
      // Hashtag extraction — fire-and-forget
      if (content) SocialPostService.extractAndStoreHashtags(post.id, content.toString().trim());
    });

    const io = req.app.get('io');
    if (!heldForReview) emitNewPost(io, fullPost, user.id);

    // Bust profile cache so the new media post appears immediately on the profile wall
    setImmediate(() => bustProfileCache(user.id));

    return res.json({ success: true, post: fullPost, pendingReview: heldForReview });
  } catch (err) {
    logger.error('createPostWithMultiMedia error', err);
    // Clean up multer temp files (multi-file uploads land in req.files) plus
    // any processed outputs staged in uploadDir. Idempotent unlinks.
    if (Array.isArray(req.files)) {
      await Promise.all(req.files.map(f => f?.path ? fs.unlink(f.path).catch(() => {}) : null));
    }
    await Promise.all(writtenFilePaths.map(p => fs.unlink(p).catch(() => {})));
    return res.status(500).json({ error: 'Failed to create post' });
  }
};

// ── Home Feed (public, no auth required) ─────────────────────────────────────

const getHomeFeed = async (req, res) => {
  try {
    const { getRedis } = require('../../../config/redis');
    const cacheKey = 'home_feed:v1';
    let payload;
    try {
      const redis = getRedis();
      const raw = await redis.get(cacheKey);
      if (raw) {
        payload = JSON.parse(raw);
      }
    } catch { /* Redis down — fall through */ }

    if (!payload) {
      const result = await SocialPostService.getHomeFeed(req.query.limit);
      payload = { success: true, ...result };
      try { await getRedis().set(cacheKey, JSON.stringify(payload), 'EX', 30); } catch { /* non-fatal */ }
    }

    // Creator geo-block: filter posts per request AFTER the shared cache is read.
    // We never store a geo-filtered payload in the cache so the cache remains correct
    // for all IPs; we only trim before sending to this specific requester.
    // Creators with their own geo exclusions (Santino/Lex) are never filtered.
    try {
      const blockedCreatorIds = await creatorGeoBlockService.getBlockedCreatorIds(req, req.session?.user?.id ?? null);
      if (blockedCreatorIds.size > 0 && Array.isArray(payload.posts)) {
        // Clone posts array — do not mutate the shared cached reference
        payload = {
          ...payload,
          posts: payload.posts.filter(p => !blockedCreatorIds.has(String(p.author_id ?? p.userId ?? p.user_id))),
        };
      }
    } catch { /* non-fatal — fail open */ }

    return res.json(payload);
  } catch (err) {
    logger.error('getHomeFeed error', err);
    return res.status(500).json({ error: 'Failed to load home feed' });
  }
};

// ── Public Profile ───────────────────────────────────────────────────────────

const getPublicProfile = async (req, res) => {
  let { userId } = req.params;

  // Short-circuit deleted/missing profiles via a Redis tombstone (24h TTL) so
  // repeated requests for a hard-deleted UUID don't hammer the DB.
  const { getRedis } = require('../../../config/redis');
  const tombstoneKey = `profile:404:${userId}`;
  try {
    const redis = getRedis();
    const tomb = await redis.get(tombstoneKey);
    if (tomb) return res.status(404).json({ error: 'User not found' });
  } catch { /* Redis down — fall through to DB */ }

  // Resolve param to canonical DB id (handles @usernames, pnptv_id UUIDs, telegram IDs)
  userId = await resolveUserId(userId);
  if (!userId) {
    try { await getRedis().set(tombstoneKey, '1', 'EX', 86400); } catch { /* non-fatal */ }
    return res.status(404).json({ error: 'User not found' });
  }

  const viewerId = req.session?.user?.id || null;
  const viewerRole = req.session?.user?.role || '';
  const isAdmin = viewerRole === 'admin' || viewerRole === 'superadmin'
    || req.session?.user?.is_pnptv_fam === true;

  // Geo-hide: if the viewer's resolved region tags overlap the creator's
  // hide_from_regions set, return a plain 404 (does not reveal why).
  if (!isAdmin && String(viewerId) !== String(userId)) {
    const geoTags = Array.isArray(req.viewerGeoTags) ? req.viewerGeoTags : [];
    if (geoTags.length) {
      try {
        const { query } = require('../../../config/postgres');
        const { rows: hr } = await query(
          `SELECT 1 FROM users WHERE id = $1 AND (COALESCE(hide_from_regions, '{}') && $2::text[]) LIMIT 1`,
          [userId, geoTags]
        );
        if (hr.length) {
          res.setHeader('X-Geo-Blocked', '1');
          return res.status(404).json({ error: 'User not found' });
        }
      } catch { /* fail-open */ }
    }
  }

  try {
    const viewerTier = viewerId
      ? await validateTierFresh(viewerId, req.session?.user?.tier || 'free')
      : 'free';
    if (viewerId && viewerTier !== (req.session?.user?.tier || 'free').toLowerCase()) {
      req.session.user.tier = viewerTier;
    }

    // Bidirectional block check: deny access if either party has blocked the other
    if (viewerId && String(viewerId) !== String(userId)) {
      const UserModel = require('../../../models/userModel');
      const [viewerBlocked, targetBlocked] = await Promise.all([
        UserModel.isBlocked(viewerId, userId),
        UserModel.isBlocked(userId, viewerId),
      ]);
      if (viewerBlocked || targetBlocked) {
        return res.status(403).json({ success: false, error: 'Profile unavailable', code: 'BLOCKED' });
      }
    }

    // Region privacy — target user has opted out of being seen from the viewer's
    // region. Behave like the profile doesn't exist (404) so the viewer can't
    // tell whether the user was hidden vs deleted. Owner viewing their own
    // profile always sees it (String equality check above already scoped block
    // to non-self, mirror that here).
    const geoTags = Array.isArray(req.viewerGeoTags) ? req.viewerGeoTags : [];
    if (!isAdmin && geoTags.length > 0 && String(viewerId || '') !== String(userId)) {
      const { rows: hideRows } = await dbQuery(
        `SELECT 1 FROM users WHERE id = $1 AND COALESCE(hide_from_regions, '{}') && $2::text[] LIMIT 1`,
        [userId, geoTags]
      );
      if (hideRows.length > 0) {
        return res.status(404).json({ error: 'User not found' });
      }
    }

    // Profile browsing is open to all authenticated users (no tier restriction).

    const isFreeViewer = false; // all authenticated users get full profile access
    const cursor = req.query.cursor;
    const limit  = req.query.limit;
    const repostsOnly = req.query.repostsOnly === 'true';

    // ── Redis response cache (90 s, tier-aware) ──────────────────────────────
    // Key encodes: canonical userId + viewer tier + pagination cursor + repostsOnly flag.
    // Admins bypass cache so they always see the unblurred, unfiltered view.
    // Per-viewer (viewerId) caching is intentionally NOT done — the per-user
    // block check and region check above already ran; the payload itself only
    // differs by tier (free vs paid) and cursor.  Cache is bust-on-write from
    // createPost / deletePost / updateProfile — see those handlers.
    const PROFILE_CACHE_TTL = 90; // seconds
    const cacheKey = `profile:public:${userId}:${viewerTier || 'guest'}:${cursor || ''}:${repostsOnly ? 'reposts' : 'all'}`;
    let cachedPayload = null;
    if (!isAdmin) {
      try {
        const redis = getRedis();
        const raw = await redis.get(cacheKey);
        if (raw) {
          const parsed = JSON.parse(raw);
          return res.json(parsed);
        }
      } catch { /* Redis down — fall through to DB */ }
    }

    const result = await SocialPostService.getPublicProfile(
      userId, viewerId, cursor, limit, viewerTier, isAdmin, repostsOnly
    );
    if (!result.profile) {
      // Soft-deleted or missing from social service — stamp tombstone so next requests skip DB
      try { await getRedis().set(tombstoneKey, '1', 'EX', 86400); } catch { /* non-fatal */ }
      return res.status(404).json({ error: 'User not found' });
    }

    const profile = result.profile;
    const pd = result.performerData;

    // Compute the PRIME/BASIC/FREE label from the target user's active
    // entitlements so the badge next to the username is always accurate,
    // even if users.tier has drifted.
    const EntitlementAccessService = require('../../../services/entitlementAccessService');
    const label = await EntitlementAccessService.getUserLabel(profile.id);

    const gamificationService = require('../../../services/gamificationService');
    const gamificationBadges = await gamificationService.getUserBadges(profile.id).catch(() => []);

    const payload = {
      success: true,
      profile: {
        id: profile.id,
        username: profile.username,
        firstName: profile.first_name,
        lastName: profile.last_name,
        bio: profile.bio,
        photoUrl: profile.photo_file_id,
        pnptvId: profile.pnptv_id,
        city: profile.city,
        country: profile.country,
        memberSince: profile.created_at,
        postCount: result.postCount,
        tier: profile.tier || EntitlementAccessService.labelToDisplayTier(label),
        label,
        creatorStatus: profile.creator_status,
        creatorType: profile.creator_type,
        creatorPriceUsd: profile.creator_price_usd ? parseFloat(profile.creator_price_usd) : null,
        creatorVerified: profile.creator_verified || false,
        creatorFeatured: profile.creator_featured || false,
        creatorSubscriberCount: profile.creator_subscriber_count || 0,
        exclusiveVideoCount: result.exclusiveVideoCount,
        exclusivePhotoCount: result.exclusivePhotoCount,
        profileColor: profile.profile_color || null,
        badges: Array.isArray(profile.badges) ? profile.badges : [],
        pnptvFam: !!profile.is_pnptv_fam,
        pnptvFamSince: profile.pnptv_fam_since
          ? new Date(profile.pnptv_fam_since).toISOString()
          : null,
        crystalCreator: !!(profile.crystal_creator_active_until
          && (String(profile.crystal_creator_active_until) === 'infinity'
              || new Date(profile.crystal_creator_active_until) > new Date())),
        partnerBadgeColor: profile.partner_badge_color || null,
        performerData: pd ? {
          id: pd.id,
          isAvailable: pd.is_available,
          basePrice: parseFloat(pd.base_price),
          averageRating: pd.rating_count > 0
            ? parseFloat((pd.total_rating / pd.rating_count).toFixed(2))
            : 0,
          totalCalls: pd.total_calls,
          availabilityMessage: pd.availability_message || null,
        } : null,
        gamificationBadges,
      },
      posts: result.posts,
      nextCursor: isFreeViewer ? null : result.nextCursor,
      freeUserLimited: isFreeViewer,
    };

    // Write to cache (non-admin, best-effort — never let Redis failure break the response)
    if (!isAdmin) {
      try {
        await getRedis().set(cacheKey, JSON.stringify(payload), 'EX', PROFILE_CACHE_TTL);
      } catch { /* non-fatal */ }
    }

    return res.json(payload);
  } catch (err) {
    logger.error('getPublicProfile error', err);
    return res.status(500).json({ error: 'Failed to load profile' });
  }
};

// ── Bulk Video Upload (performers only) ───────────────────────────────────────

const bulkCreateVideos = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;

  // Verify active creator status and 2257 compliance
  try {
    const creatorCheck = await dbQuery(
      'SELECT creator_status, identity_verified, identity_verification_required_by FROM users WHERE id = $1',
      [user.id]
    );
    const creatorRow = creatorCheck.rows[0];
    if (creatorRow?.creator_status !== 'active') {
      if (req.files) {
        for (const f of req.files) await fs.unlink(f.path).catch(() => {});
      }
      return res.status(403).json({ error: 'Only active creators can bulk upload videos' });
    }
    if (!IdentityVerificationService.is2257Compliant(creatorRow)) {
      if (req.files) {
        for (const f of req.files) await fs.unlink(f.path).catch(() => {});
      }
      return res.status(403).json({
        success: false,
        error: 'identity_verification_required',
        message: 'Complete identity verification (18 U.S.C. § 2257) before posting content.',
      });
    }
  } catch (err) {
    logger.error('bulkCreateVideos: creator check failed', err);
    return res.status(500).json({ error: 'Failed to verify creator status' });
  }

  if (!req.files || req.files.length === 0) {
    return res.status(400).json({ error: 'No video files uploaded' });
  }

  const rawCaptions = req.body.captions;
  const rawExclusive = req.body.isExclusive;
  const rawShareable = req.body.isShareable;
  const rawAiGenerated = req.body.isAiGenerated;
  const captions = Array.isArray(rawCaptions) ? rawCaptions : (rawCaptions ? [rawCaptions] : []);
  const exclusiveArr = Array.isArray(rawExclusive) ? rawExclusive : (rawExclusive ? [rawExclusive] : []);
  const shareableArr = Array.isArray(rawShareable) ? rawShareable : (rawShareable ? [rawShareable] : []);
  const aiGeneratedArr = Array.isArray(rawAiGenerated) ? rawAiGenerated : (rawAiGenerated ? [rawAiGenerated] : []);

  const uploadDir = path.join(__dirname, '../../../../../public/uploads/posts');
  await fs.mkdir(uploadDir, { recursive: true });

  const createdPosts = [];
  const errors = [];

  for (let i = 0; i < req.files.length; i++) {
    const file = req.files[i];
    const caption = (captions[i] || '').trim() || '🎬';
    const exclusive = exclusiveArr[i] === 'true';
    const shareable = shareableArr[i] !== 'false';
    const isAiGenerated = aiGeneratedArr[i] === 'true' || aiGeneratedArr[i] === true;

    if (caption.length > 5000) {
      await fs.unlink(file.path).catch(() => {});
      errors.push({ index: i, error: 'Caption too long (max 5000 chars)' });
      continue;
    }

    try {
      // Validate magic bytes from first 4100 bytes
      const headerBuf = Buffer.alloc(4100);
      const fd = await fs.open(file.path, 'r');
      await fd.read(headerBuf, 0, 4100, 0);
      await fd.close();

      const detected = await FileType.fromBuffer(headerBuf);
      const detectedMime = detected?.mime;
      const isValidVideo = detectedMime === 'video/mp4' || detectedMime === 'video/webm';

      if (!isValidVideo) {
        logger.warn('bulkCreateVideos: rejected file — magic bytes mismatch', { userId: user.id, index: i, detectedMime });
        await fs.unlink(file.path).catch(() => {});
        errors.push({ index: i, error: 'Invalid file type — only mp4/webm allowed' });
        continue;
      }

      const ext = detectedMime === 'video/webm' ? 'webm' : 'mp4';
      const filename = `vid-${user.id}-${Date.now()}-${i}.${ext}`;
      const finalPath = path.join(uploadDir, filename);
      await fs.rename(file.path, finalPath);
      const mediaUrl = `/uploads/posts/${filename}`;

      // Burn watermark before thumbnail + R2 upload so thumbnail is derived
      // from the watermarked frame. Non-fatal.
      try {
        const wmPath = finalPath + '.watermark.' + ext;
        await require('../../../services/watermarkService').applyVideoWatermark(finalPath, wmPath, user.username);
        await fs.unlink(finalPath).catch(() => {});
        await fs.rename(wmPath, finalPath);
      } catch (wmErr) {
        logger.warn('bulkCreateVideos watermark failed, keeping original', { userId: user.id, index: i, error: wmErr.message });
      }

      // Generate thumbnail (non-fatal)
      let videoThumbnailUrl = null;
      const thumbFilename = `thumb-${user.id}-${Date.now()}-${i}.jpg`;
      const thumbPath = path.join(uploadDir, thumbFilename);
      try {
        await new Promise((resolve, reject) => {
          ffmpeg(finalPath)
            .screenshots({ count: 1, timemarks: ['2'], filename: thumbFilename, folder: uploadDir })
            .on('end', resolve)
            .on('error', reject);
        });
        videoThumbnailUrl = `/uploads/posts/${thumbFilename}`;
      } catch (thumbErr) {
        logger.warn('bulkCreateVideos: thumbnail generation failed', { userId: user.id, index: i, err: thumbErr.message });
      }

      // Upload to object storage (R2) if configured. We keep the local file
      // as a backup until the migration script confirms successful R2 sync;
      // the video access guard will prefer R2 (presigned URL redirect) when
      // both copies exist. Failures here are non-fatal — disk copy still works.
      try {
        const objectStorage = require('../../../services/objectStorageService');
        if (objectStorage.isConfigured()) {
          await objectStorage.uploadFile(finalPath, `posts/${filename}`, detectedMime === 'video/webm' ? 'video/webm' : 'video/mp4');
          logger.info('Video uploaded to object storage', { userId: user.id, key: `posts/${filename}` });
          if (videoThumbnailUrl) {
            try {
              await objectStorage.uploadFile(thumbPath, `posts/${thumbFilename}`, 'image/jpeg');
            } catch (thumbUploadErr) {
              logger.warn('Thumbnail R2 upload failed (non-fatal)', { error: thumbUploadErr.message });
            }
          }
        }
      } catch (uploadErr) {
        logger.error('Object storage upload failed — falling back to disk-only', {
          userId: user.id, filename, error: uploadErr.message,
        });
      }

      const post = await SocialPostService.createPost(
        user.id, caption, mediaUrl, 'video', null, null, false, exclusive, shareable, videoThumbnailUrl,
        null, null, null, null, null, isAiGenerated
      );

      const authorPhoto = await getUserPhotoFromDb(user.id) || user.photoUrl || null;
      const fullPost = {
        ...post,
        author_id: user.id,
        author_username: user.username,
        author_first_name: user.firstName || user.first_name,
        author_photo: authorPhoto,
        liked_by_me: false,
      };
      createdPosts.push(fullPost);

      const io = req.app.get('io');
      emitNewPost(io, fullPost, user.id);
    } catch (err) {
      logger.error('bulkCreateVideos: error processing file', { userId: user.id, index: i, err });
      await fs.unlink(file.path).catch(() => {});
      errors.push({ index: i, error: 'Failed to process video' });
    }
  }

  if (createdPosts.length === 0) {
    return res.status(400).json({ error: 'No videos could be processed', details: errors });
  }
  return res.json({ success: true, posts: createdPosts, errors });
};

// ── Get Single Post (public, no auth required) ────────────────────────────────

const getPost = async (req, res) => {
  const id = parsePostId(req, res);
  if (!id) return;
  try {
    const viewerId = req.session?.user?.id || null;
    const { rows } = await dbQuery(
      `SELECT sp.id, sp.content, sp.media_url, sp.media_type, sp.media_urls, sp.video_thumbnail_url,
              sp.video_title, sp.video_description, sp.metadata,
              sp.reply_to_id, sp.repost_of_id,
              sp.likes_count, sp.reposts_count, sp.replies_count,
              sp.is_exclusive, sp.is_shareable, sp.is_wof, sp.is_promoted, sp.created_at,
              COALESCE(sp.content_tier, 'free') as content_tier,
              u.id as author_id, u.username as author_username,
              u.first_name as author_first_name, u.photo_file_id as author_photo,
              u.city as author_city, u.country as author_country,
              u.creator_status as author_creator_status, u.creator_type as author_creator_type,
              u.creator_verified as author_creator_verified, u.creator_price_usd as author_creator_price,
              (
                (SELECT COUNT(*)::int FROM channel_videos cv
                   JOIN creator_channels cc ON cc.id = cv.channel_id
                 WHERE cc.creator_id = u.id AND cv.status = 'published')
                +
                (SELECT COUNT(*)::int FROM social_posts sp2
                 WHERE sp2.user_id = u.id AND sp2.is_exclusive = true
                   AND sp2.media_type = 'video' AND sp2.is_deleted = false)
              ) AS author_exclusive_video_count,
              ${viewerId
                ? `EXISTS(SELECT 1 FROM social_post_likes l WHERE l.post_id=sp.id AND l.user_id=$2) as liked_by_me,
                   EXISTS(
                     SELECT 1 FROM social_posts rme
                      WHERE rme.user_id = $2::text
                        AND rme.repost_of_id = sp.id
                        AND (rme.content IS NULL OR rme.content = '')
                        AND rme.quoted_post_id IS NULL
                        AND rme.is_deleted = false
                   ) AS is_reposted_by_me`
                : 'false as liked_by_me, false as is_reposted_by_me'},
              rp.content          AS repost_content,
              rp.created_at       AS repost_created_at,
              rp.media_url        AS repost_media_url,
              rp.media_type       AS repost_media_type,
              rp.video_thumbnail_url AS repost_video_thumbnail_url,
              rp.mux_playback_id  AS repost_mux_playback_id,
              rp.media_urls       AS repost_media_urls,
              rp.is_exclusive     AS repost_is_exclusive,
              COALESCE(rp.content_tier, 'free') AS repost_content_tier,
              ru.username         AS repost_author_username,
              ru.first_name       AS repost_author_first_name
       FROM social_posts sp
       JOIN users u ON sp.user_id = u.id
       LEFT JOIN social_posts rp ON sp.repost_of_id = rp.id AND rp.is_deleted = false
       LEFT JOIN users ru ON rp.user_id = ru.id
       WHERE sp.id = $1 AND sp.is_deleted = false`,
      viewerId ? [id, viewerId] : [id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Post not found' });
    const row = rows[0];
    const photo = row.author_photo;

    // Geo-hide: 404 the post if the author OR any tagged user has region-hid
    // the current viewer. Admins + the author themselves bypass.
    {
      const vRole = String(req.session?.user?.role || '').toLowerCase();
      const isAdmin = vRole === 'admin' || vRole === 'superadmin';
      const selfAuthor = viewerId && String(viewerId) === String(row.author_id);
      const gTags = Array.isArray(req.viewerGeoTags) ? req.viewerGeoTags : [];
      if (!isAdmin && !selfAuthor && gTags.length) {
        try {
          const { rows: hit } = await dbQuery(
            `SELECT 1
               FROM social_posts sp
               JOIN users u ON u.id = sp.user_id
              WHERE sp.id = $1
                AND (
                  (COALESCE(u.hide_from_regions, '{}') && $2::text[])
                  OR EXISTS (
                    SELECT 1 FROM post_mentions pm
                      JOIN users ut ON ut.id = pm.mentioned_user_id
                     WHERE pm.post_id = sp.id
                       AND pm.mention_type = 'tag'
                       AND (COALESCE(ut.hide_from_regions, '{}') && $2::text[])
                  )
                )
              LIMIT 1`,
            [id, gTags]
          );
          if (hit.length) {
            res.setHeader('X-Geo-Blocked', '1');
            return res.status(404).json({ error: 'Post not found' });
          }
        } catch { /* fail-open */ }
      }
    }

    // H-06: Determine whether this post should be locked for the viewer.
    // Exclusive posts (is_exclusive=true OR content_tier='prime') are locked when:
    //   - The viewer is unauthenticated, OR
    //   - The viewer is not the post author AND does not have PRIME tier/admin role
    const viewerRole = req.session?.user?.role || '';
    const viewerIsAdmin = viewerRole === 'admin' || viewerRole === 'superadmin';
    const isAuthor = viewerId && String(viewerId) === String(row.author_id);
    const postTier = (row.content_tier || 'free').toLowerCase();
    const isExclusivePost = row.is_exclusive === true || postTier === 'prime';
    // HIGH-04: re-validate PRIME tier from DB/cache to prevent stale-session access
    const viewerTier = viewerId
      ? await validateTierFresh(viewerId, req.session?.user?.tier || 'free')
      : 'free';
    if (viewerId && viewerTier !== (req.session?.user?.tier || 'free').toLowerCase()) {
      req.session.user.tier = viewerTier;
    }
    // All authenticated users can see exclusive posts (ad-supported open platform).
    // Unauthenticated viewers are still locked — they must sign up first.
    const viewerHasAccess = viewerIsAdmin || isAuthor || viewerId !== null;
    let contentLocked = isExclusivePost && !viewerHasAccess;
    // Track why we locked so the frontend can show the right upsell.
    // 'not_prime' → viewer isn't PRIME; 'not_subscribed' → viewer is PRIME but lacks the per-creator subscription.
    let lockedReason = contentLocked ? 'not_prime' : null;

    // M-2: For exclusive posts where the viewer IS prime, also verify they have an active
    // creator subscription for this post's author — prime alone is not enough,
    // EXCEPT for Santino/Lex where PRIME entitlement IS the unlock mechanism.
    const { isPrimeCoFounder } = require('../../../services/entitlementAccessService');
    const authorIsPrimeCoFounder = isPrimeCoFounder(row.author_id);
    if (isExclusivePost && !contentLocked && viewerTier === 'prime' && viewerId && !isAuthor && !viewerIsAdmin && !authorIsPrimeCoFounder) {
      try {
        const postAuthorId = String(row.author_id);
        const { rows: subCheck } = await dbQuery(
          `SELECT 1 FROM creator_subscriptions
           WHERE subscriber_id = $1
             AND creator_id = $2
             AND status = 'active'
             AND (expires_at IS NULL OR expires_at > NOW())
           LIMIT 1`,
          [String(viewerId), postAuthorId]
        );
        if (!subCheck.length) {
          contentLocked = true;
          lockedReason = 'not_subscribed';
        }
      } catch (subErr) {
        logger.error('getPost: creator subscription check failed', { viewerId, err: subErr.message });
        contentLocked = true;
        lockedReason = 'not_subscribed';
      }
    }

    // Channel Pass bypass: if viewer holds an active creator-subscription entitlement
    // for this post's author, unlock regardless of PRIME tier or creator sub.
    if (contentLocked && viewerId && !isAuthor && !viewerIsAdmin) {
      try {
        const channelPassService = require('../../../services/channelPassService');
        const hasPass = await channelPassService.checkActiveEntitlement(viewerId, String(row.author_id));
        if (hasPass) {
          contentLocked = false;
          lockedReason = null;
        }
      } catch (passErr) {
        logger.warn('getPost: channel pass check failed — leaving post locked', { viewerId, err: passErr.message });
      }
    }

    // Enrichment for the paywall UI (only when locked). Video posts get the
    // blurred preview clip + inline NP checkout hints.
    let previewGifUrl = null;
    let isVideoExclusive = false;
    if (contentLocked) {
      const mediaType = (row.media_type || '').toLowerCase();
      isVideoExclusive = mediaType.startsWith('video');
      if (isVideoExclusive) {
        const meta = typeof row.metadata === 'string'
          ? (() => { try { return JSON.parse(row.metadata); } catch { return null; } })()
          : (row.metadata || null);
        previewGifUrl = meta?.preview_gif_url || null;
      }
    }

    const post = {
      ...row,
      author_photo: isValidPhotoUrl(photo) ? photo : null,
      is_shareable: row.is_shareable !== false,
      content_locked: contentLocked,
      // Mirror the signals used by feed/creator endpoints so SocialPostCard's
      // existing locked-card UI fires here too. Without these, PostDetail would
      // render a blank card for non-PRIME viewers instead of the upgrade prompt.
      is_exclusive: contentLocked ? true : (row.is_exclusive === true),
      exclusive_status: contentLocked ? 'locked' : undefined,
      locked_reason: contentLocked ? lockedReason : undefined,
      // Null out sensitive content when locked so it is not exposed in the response
      content: contentLocked ? null : row.content,
      media_url: contentLocked ? null : row.media_url,
      media_urls: contentLocked ? null : row.media_urls,
      // M-3: Null video metadata fields so locked posts don't leak title/thumbnail
      video_thumbnail_url: contentLocked ? null : row.video_thumbnail_url,
      video_title: contentLocked ? null : (row.video_title || null),
      video_description: contentLocked ? null : (row.video_description || null),
      // Paywall enrichment (only populated when contentLocked === true)
      preview_gif_url: contentLocked ? previewGifUrl : undefined,
      is_video_exclusive: contentLocked ? isVideoExclusive : undefined,
      unlock_target: contentLocked ? (authorIsPrimeCoFounder ? 'prime' : 'creator_sub') : undefined,
      plan_slug: contentLocked ? (authorIsPrimeCoFounder ? 'monthly-pass' : null) : undefined,
      creator_channel_url: contentLocked && row.author_username ? `/c/${row.author_username}` : undefined,
    };
    // FIX 4: attach resolved_mentions so the single-post detail view renders
    // clickable @usernames matching the feed/wall contract.
    try {
      const { hydrateResolvedMentions, hydrateChannelPromoMedia } = require('../../../services/socialPostService');
      await hydrateResolvedMentions([post]);
      // Refresh stale Mux URLs on channel_promo posts (matches feed hydrator).
      await hydrateChannelPromoMedia([post]);
    } catch (hyErr) {
      logger.warn('getPost: hydrate failed', { postId: id, err: hyErr.message });
      post.resolved_mentions = post.resolved_mentions || [];
    }
    return res.json({ success: true, post });
  } catch (err) {
    logger.error('getPost error', err);
    return res.status(500).json({ error: 'Failed to load post' });
  }
};

// ── Public Post (no auth, non-exclusive only, minimal fields for OG) ──────────

const getPublicPost = async (req, res) => {
  const id = parseInt(req.params.postId, 10);
  if (!Number.isFinite(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid post ID' });
  }

  try {
    // FIX 6 (audit 2026-09-04): the previous filter only checked `is_exclusive`
    // and leaked content_tier='prime', channel-gated, and hangout-gated posts
    // to unauthenticated callers via the OG/public share endpoint. Tighten to
    // strictly free, no-channel, no-hangout posts.
    const result = await dbQuery(
      `SELECT
         sp.id,
         LEFT(sp.content, 200)   AS content,
         sp.content              AS full_content,
         sp.media_url,
         sp.media_type,
         sp.media_urls,
         sp.video_thumbnail_url,
         u.username              AS author_username,
         u.first_name            AS author_first_name,
         u.photo_file_id         AS author_photo
       FROM social_posts sp
       JOIN users u ON sp.user_id = u.id
       WHERE sp.id = $1
         AND sp.is_deleted = false
         AND sp.is_exclusive IS NOT TRUE
         AND COALESCE(sp.content_tier, 'free') = 'free'
         AND sp.channel_id IS NULL
         AND sp.hangout_group_id IS NULL`,
      [id]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: 'Post not found', code: 'NOT_FOUND_OR_GATED' });
    }

    const post = result.rows[0];

    // Normalize media_urls if stored as a JSON string
    if (post.media_urls && typeof post.media_urls === 'string') {
      try {
        post.media_urls = JSON.parse(post.media_urls);
      } catch (_) {
        post.media_urls = null;
      }
    }

    // Only expose web-servable photo URLs — not Telegram file IDs
    if (!isValidPhotoUrl(post.author_photo)) {
      post.author_photo = null;
    }

    // FIX 4: attach resolved_mentions (parsed from full content so unresolved
    // usernames still surface, then stripped of the internal field before
    // returning so we don't leak more than the 200-char preview).
    try {
      const { hydrateResolvedMentions } = require('../../../services/socialPostService');
      const clone = { id: post.id, content: post.full_content };
      await hydrateResolvedMentions([clone]);
      post.resolved_mentions = clone.resolved_mentions || [];
    } catch (hyErr) {
      logger.warn('getPublicPost: resolved_mentions hydrate failed', { postId: id, err: hyErr.message });
      post.resolved_mentions = [];
    }
    delete post.full_content;

    return res.json({ success: true, post });
  } catch (err) {
    logger.error('getPublicPost error', err);
    return res.status(500).json({ error: 'Failed to load post' });
  }
};

// ── Mention autocomplete search ───────────────────────────────────────────────

const searchMentions = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const q = (req.query.q || '').trim();
  if (!q || q.length < 1) return res.json({ success: true, users: [] });
  try {
    const creatorsOnly = req.query.creators_only === '1' || req.query.creators_only === 'true';
    const users = creatorsOnly
      ? await mentionService.searchCreatorsForTag(q, 8)
      : await mentionService.searchUsersForMention(q, 8);
    return res.json({ success: true, users });
  } catch (err) {
    logger.error('searchMentions error', err);
    return res.status(500).json({ error: 'Failed to search users' });
  }
};

const assignPostToChannel = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const postId = parsePostId(req, res); if (!postId) return;
  const channelId = parseInt(req.body.channelId, 10);
  if (!Number.isFinite(channelId)) return res.status(400).json({ error: 'Valid channelId is required' });

  try {
    // Verify post ownership
    const postRes = await dbQuery('SELECT user_id, channel_id FROM social_posts WHERE id = $1 AND is_deleted = false', [postId]);
    if (!postRes.rows.length || postRes.rows[0].user_id !== user.id) {
      return res.status(404).json({ error: 'Post not found or not yours' });
    }
    // Verify channel ownership or collaborator access
    const chRes = await dbQuery('SELECT creator_id, collaborators FROM creator_channels WHERE id = $1 AND is_active = true', [channelId]);
    if (!chRes.rows.length) return res.status(404).json({ error: 'Channel not found or not yours' });
    const ch = chRes.rows[0];
    const isOwner = ch.creator_id === user.id;
    const isCollaborator = Array.isArray(ch.collaborators) && ch.collaborators.includes(String(user.id));
    if (!isOwner && !isCollaborator) {
      return res.status(404).json({ error: 'Channel not found or not yours' });
    }
    const oldChannelId = postRes.rows[0].channel_id;
    await dbQuery('UPDATE social_posts SET channel_id = $1 WHERE id = $2', [channelId, postId]);
    // Recalculate post_count
    await dbQuery('UPDATE creator_channels SET post_count = (SELECT COUNT(*) FROM social_posts WHERE channel_id = $1 AND is_deleted = false) WHERE id = $1', [channelId]);
    if (oldChannelId && oldChannelId !== channelId) {
      await dbQuery('UPDATE creator_channels SET post_count = (SELECT COUNT(*) FROM social_posts WHERE channel_id = $1 AND is_deleted = false) WHERE id = $1', [oldChannelId]);
    }
    return res.json({ success: true });
  } catch (err) {
    logger.error('assignPostToChannel error', err);
    return res.status(500).json({ error: 'Failed to assign post to channel' });
  }
};

const unassignPostFromChannel = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const postId = parsePostId(req, res); if (!postId) return;

  try {
    const postRes = await dbQuery('SELECT user_id, channel_id FROM social_posts WHERE id = $1 AND is_deleted = false', [postId]);
    if (!postRes.rows.length || postRes.rows[0].user_id !== user.id) {
      return res.status(404).json({ error: 'Post not found or not yours' });
    }
    const oldChannelId = postRes.rows[0].channel_id;
    if (!oldChannelId) return res.json({ success: true }); // already unassigned

    await dbQuery('UPDATE social_posts SET channel_id = NULL WHERE id = $1', [postId]);
    await dbQuery('UPDATE creator_channels SET post_count = (SELECT COUNT(*) FROM social_posts WHERE channel_id = $1 AND is_deleted = false) WHERE id = $1', [oldChannelId]);
    return res.json({ success: true });
  } catch (err) {
    logger.error('unassignPostFromChannel error', err);
    return res.status(500).json({ error: 'Failed to unassign post from channel' });
  }
};

// ── Hangout Feed ──────────────────────────────────────────────────────────────

const getHangoutFeed = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    // Must be a member
    const memberCheck = await dbQuery(
      'SELECT 1 FROM hangout_group_members WHERE group_id=$1 AND user_id=$2 AND (is_banned = false OR is_banned IS NULL)',
      [groupId, user.id]
    );
    if (!memberCheck.rows.length) return res.status(403).json({ error: 'Must be a group member' });

    // Check feed visibility
    const groupCheck = await dbQuery('SELECT feed_visibility FROM hangout_groups WHERE id=$1', [groupId]);
    if (!groupCheck.rows.length) return res.status(404).json({ error: 'Group not found' });
    if (groupCheck.rows[0].feed_visibility === 'ghost') return res.json({ success: true, posts: [], nextCursor: null });

    const isAdmin = user.role === 'admin' || user.role === 'superadmin';
    const viewerTier = await validateTierFresh(user.id, user.tier || 'free');
    const blockedRes = await dbQuery('SELECT blocked FROM users WHERE id = $1', [user.id]);
    const blockedIds = (blockedRes.rows[0]?.blocked || []).map(Number);

    const result = await SocialPostService.getHangoutFeed(groupId, user.id, req.query.cursor, req.query.limit, viewerTier, isAdmin, blockedIds);
    return res.json({ success: true, ...result });
  } catch (err) {
    logger.error('getHangoutFeed error', err);
    return res.status(500).json({ error: 'Failed to load hangout feed' });
  }
};

// ── Drop to Feed — promote a chat message into a hangout feed post ───────────

const dropToFeed = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  const { messageId, note } = req.body;
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });
  if (!messageId) return res.status(400).json({ error: 'messageId required' });
  const safeNote = (typeof note === 'string' ? note.trim().slice(0, 500) : '') || '';

  const msgId = parseInt(messageId, 10);
  if (!Number.isFinite(msgId) || msgId <= 0) return res.status(400).json({ error: 'Invalid messageId' });

  try {
    // Must be member
    const memberCheck = await dbQuery(
      'SELECT role FROM hangout_group_members WHERE group_id=$1 AND user_id=$2 AND (is_banned = false OR is_banned IS NULL)',
      [groupId, user.id]
    );
    if (!memberCheck.rows.length) return res.status(403).json({ error: 'Must be a group member' });

    // Group must not be ghost
    const groupCheck = await dbQuery('SELECT feed_visibility, name FROM hangout_groups WHERE id=$1', [groupId]);
    if (!groupCheck.rows.length) return res.status(404).json({ error: 'Group not found' });
    if (groupCheck.rows[0].feed_visibility === 'ghost') return res.status(403).json({ error: 'This group does not have a feed' });

    // Fetch the chat message
    const msgRes = await dbQuery(
      `SELECT id, room, user_id, content, media_url, media_type, media_thumb_url, media_width, media_height
       FROM chat_messages WHERE id=$1 AND room=$2 AND is_deleted = false`,
      [msgId, `hangout:${groupId}`]
    );
    if (!msgRes.rows.length) return res.status(404).json({ error: 'Message not found' });

    const msg = msgRes.rows[0];

    // Only the message author or a moderator/owner can drop to feed
    const isOwnerOrMod = memberCheck.rows[0].role === 'owner' || memberCheck.rows[0].role === 'moderator';
    if (String(msg.user_id) !== String(user.id) && !isOwnerOrMod) {
      return res.status(403).json({ error: 'Only the author or a moderator can drop this to the feed' });
    }

    // Check if already dropped
    const existingCheck = await dbQuery('SELECT id FROM social_posts WHERE source_message_id=$1', [msgId]);
    if (existingCheck.rows.length) return res.status(409).json({ error: 'This message has already been dropped to the feed' });

    // Create the post — note (user comment) takes priority over raw message content
    const postContent = safeNote || msg.content || '';
    const post = await SocialPostService.createPost(
      msg.user_id, postContent, msg.media_url, msg.media_type,
      null, null, false, false, true, msg.media_thumb_url || null, null, null,
      groupId, msgId
    );

    const authorPhoto = await getUserPhotoFromDb(msg.user_id);
    const authorRes = await dbQuery('SELECT username, first_name FROM users WHERE id=$1', [msg.user_id]);
    const author = authorRes.rows[0] || {};

    const fullPost = {
      ...post,
      author_id: msg.user_id,
      author_username: author.username || '',
      author_first_name: author.first_name || '',
      author_photo: authorPhoto,
      liked_by_me: false,
      hangout_group_id: groupId,
      hangout_group_name: groupCheck.rows[0].name,
    };

    // Emit to hangout feed room
    const io = req.app.get('io');
    if (io) io.to(`hangout:${groupId}`).emit('hangout:feed:new_post', fullPost);

    return res.json({ success: true, post: fullPost });
  } catch (err) {
    logger.error('dropToFeed error', err);
    return res.status(500).json({ error: 'Failed to drop to feed' });
  }
};

// ── User hangout activity (for profiles) ─────────────────────────────────────

const getUserHangoutActivity = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const targetUserId = req.params.userId || user.id;

  try {
    // Public hangouts the user is a member of (with message count as activity)
    const { rows } = await dbQuery(
      `SELECT g.id, g.name, g.avatar_url, g.is_main, g.is_public, g.feed_visibility,
              (SELECT COUNT(*)::int FROM hangout_group_members m WHERE m.group_id = g.id) as member_count,
              (SELECT COUNT(*)::int FROM chat_messages cm WHERE cm.room = 'hangout:' || g.id::text AND cm.user_id = $1 AND cm.is_deleted = false) as message_count,
              (SELECT MAX(cm.created_at) FROM chat_messages cm WHERE cm.room = 'hangout:' || g.id::text AND cm.user_id = $1 AND cm.is_deleted = false) as last_active_at
       FROM hangout_groups g
       JOIN hangout_group_members gm ON gm.group_id = g.id AND gm.user_id = $1
       WHERE g.is_public = true
       ORDER BY last_active_at DESC NULLS LAST
       LIMIT 10`,
      [targetUserId]
    );

    return res.json({
      success: true,
      hangouts: rows.map(r => ({
        id: r.id,
        name: r.name,
        avatarUrl: r.avatar_url,
        isMain: r.is_main,
        memberCount: r.member_count,
        messageCount: r.message_count,
        lastActiveAt: r.last_active_at,
      })),
    });
  } catch (err) {
    logger.error('getUserHangoutActivity error', err);
    return res.status(500).json({ error: 'Failed to load hangout activity' });
  }
};

const getHashtagFeed = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const tag = (req.query.tag || '').trim();
  if (!tag) return res.status(400).json({ error: 'Missing tag parameter' });
  try {
    const isAdmin = user.role === 'admin' || user.role === 'superadmin' || EntitlementAccessService.isSuperGod(user.id);
    const viewerTier = await validateTierFresh(user.id, user.tier || 'free');
    if (viewerTier !== (user.tier || 'free').toLowerCase()) req.session.user.tier = viewerTier;
    const blockedRes = await dbQuery('SELECT blocked FROM users WHERE id = $1', [user.id]);
    const blockedIds = (blockedRes.rows[0]?.blocked || []).map(Number);
    const result = await SocialPostService.getHashtagFeed(
      user.id, tag, req.query.cursor, req.query.limit, viewerTier, isAdmin, blockedIds
    );
    // Creator geo-block: strip posts from geo-excluded creators
    // Creators with their own geo exclusions (Santino/Lex) are never filtered.
    try {
      const blockedCreatorIds = await creatorGeoBlockService.getBlockedCreatorIds(req, req.session?.user?.id ?? null);
      if (blockedCreatorIds.size > 0 && Array.isArray(result.posts)) {
        result.posts = result.posts.filter(p => !blockedCreatorIds.has(String(p.author_id ?? p.userId ?? p.user_id)));
      }
    } catch { /* non-fatal — fail open */ }
    return res.json({ success: true, ...result });
  } catch (err) {
    logger.error('getHashtagFeed error', err);
    return res.status(500).json({ error: 'Failed to load hashtag feed' });
  }
};

// ── Share a post to one or more hangouts ─────────────────────────────────────
// POST /api/webapp/social/posts/:postId/share-to-hangouts
// Body: { groupIds: number[] (max 10), note?: string }
// Response: { success, results: [{ groupId, status: "sent"|"skipped", messageId?, reason? }] }
const sharePostToHangouts = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const postId = parseInt(req.params.postId, 10);
  if (!Number.isFinite(postId) || postId <= 0) {
    return res.status(400).json({ error: 'Invalid postId' });
  }

  const { groupIds, note } = req.body || {};
  if (!Array.isArray(groupIds) || groupIds.length === 0) {
    return res.status(400).json({ error: 'groupIds required' });
  }
  if (groupIds.length > 10) {
    return res.status(400).json({ error: 'Max 10 hangouts per share' });
  }

  const normalizedIds = Array.from(new Set(
    groupIds.map((n) => parseInt(n, 10)).filter((n) => Number.isFinite(n) && n > 0)
  ));
  if (normalizedIds.length === 0) {
    return res.status(400).json({ error: 'No valid groupIds' });
  }

  // Auto-join main hangout before membership check (idempotent via ON CONFLICT DO NOTHING)
  await dbQuery(
    `INSERT INTO hangout_group_members (group_id, user_id, role)
     SELECT id, $1, 'member' FROM hangout_groups WHERE is_main = true
     ON CONFLICT DO NOTHING`,
    [user.id]
  );

  // Fetch source post with all fields needed for a rich card snapshot
  const { rows: postRows } = await dbQuery(
    `SELECT sp.id, sp.user_id, sp.content, sp.media_url, sp.media_type,
            sp.is_deleted, sp.is_shareable, sp.is_exclusive, sp.content_tier,
            sp.video_title, sp.video_description, sp.video_thumbnail_url,
            sp.created_at AS post_created_at,
            u.username AS author_username, u.first_name AS author_first_name,
            u.photo_file_id AS author_photo, u.creator_status AS author_creator_status,
            u.tier AS author_tier,
            (SELECT COUNT(*)::int FROM social_post_likes l WHERE l.post_id = sp.id) AS likes_count,
            (SELECT COUNT(*)::int FROM social_posts r WHERE r.reply_to_id = sp.id AND r.is_deleted = false) AS replies_count
       FROM social_posts sp
       JOIN users u ON u.id = sp.user_id
      WHERE sp.id = $1`,
    [postId]
  );
  const post = postRows[0];
  if (!post || post.is_deleted) {
    return res.status(404).json({ error: 'Post not found' });
  }
  if (post.is_shareable === false) {
    return res.status(403).json({ error: 'This post is not shareable', code: 'NOT_SHAREABLE' });
  }

  const noteText = typeof note === 'string' ? note.trim().slice(0, 500) : '';
  const authorHandle = post.author_username ? `@${post.author_username}` : (post.author_first_name || 'User');
  const preview = (post.content || '').trim().slice(0, 180);
  const postUrl = `https://pnptv.app/social/post/${post.id}`;

  // Build the message body — visible to any client that doesn't know post_card type
  const bodyParts = [];
  if (noteText) bodyParts.push(noteText);
  bodyParts.push(`📎 ${authorHandle}:`);
  if (preview) bodyParts.push(preview + (post.content && post.content.length > 180 ? '…' : ''));
  bodyParts.push(postUrl);
  const content = bodyParts.join('\n');

  const resolvePhoto = (p) => (p && (p.startsWith('/') || p.startsWith('http'))) ? p : null;

  // Exclusive or tier-gated posts: share the card but strip the actual media URL
  // so non-entitled recipients see a locked preview instead of the raw content.
  const isGated = post.content_tier === 'PRIME' || post.content_tier === 'prime' || post.content_tier === 'member';
  const shouldStripMedia = post.is_exclusive || isGated;
  const meta = {
    postId: post.id,
    snapshot: {
      authorUsername: post.author_username || null,
      authorFirstName: post.author_first_name || null,
      authorPhoto: resolvePhoto(post.author_photo),
      authorCreatorStatus: post.author_creator_status || null,
      authorTier: post.author_tier || null,
      content: preview || null,
      mediaUrl: shouldStripMedia ? null : (post.media_url || null),
      mediaType: post.media_type || null,
      mediaThumbUrl: shouldStripMedia ? null : (post.video_thumbnail_url || null),
      videoTitle: post.video_title || null,
      videoDescription: post.video_description || null,
      videoThumbnailUrl: post.video_thumbnail_url || null,
      isExclusive: post.is_exclusive ? true : undefined,
      contentTier: post.content_tier || null,
      likesCount: post.likes_count || 0,
      repliesCount: post.replies_count || 0,
      postCreatedAt: post.post_created_at || null,
      note: noteText || null,
    },
  };

  // Look up sender display fields once
  const { rows: senderRows } = await dbQuery(
    `SELECT photo_file_id, username, first_name FROM users WHERE id = $1`,
    [user.id]
  );
  const senderPhoto = senderRows[0]?.photo_file_id && (senderRows[0].photo_file_id.startsWith('/') || senderRows[0].photo_file_id.startsWith('http'))
    ? senderRows[0].photo_file_id : null;
  const senderUsername = senderRows[0]?.username || user.username || null;
  const senderFirstName = senderRows[0]?.first_name || user.firstName || user.first_name || null;

  const io = req.app.get('io');
  const results = [];

  for (const groupId of normalizedIds) {
    try {
      // Topics are child groups (parent_group_id set); membership lives on the
      // parent. channel_id is a foreign key into creator_channels — NOT a
      // hangout_groups.id — so it must never be used as memberCheckId.
      const { rows: groupMeta } = await dbQuery(
        `SELECT parent_group_id FROM hangout_groups WHERE id = $1`,
        [groupId]
      );
      const parentGroupId = groupMeta[0]?.parent_group_id ?? null;
      const memberCheckId = parentGroupId ?? groupId;

      const isSuperAdmin = user.role === 'admin' || user.role === 'superadmin';

      // Membership check — use parent group ID for topics; admins bypass
      const { rows: memberRows } = await dbQuery(
        `SELECT is_banned, is_muted, muted_until FROM hangout_group_members
          WHERE group_id = $1 AND user_id = $2`,
        [memberCheckId, user.id]
      );
      if (memberRows.length === 0 && !isSuperAdmin) {
        results.push({ groupId, status: 'skipped', reason: 'not_a_member' });
        continue;
      }
      if (memberRows[0]?.is_banned) {
        results.push({ groupId, status: 'skipped', reason: 'banned' });
        continue;
      }
      if (memberRows[0]?.is_muted && (!memberRows[0].muted_until || new Date(memberRows[0].muted_until) > new Date())) {
        results.push({ groupId, status: 'skipped', reason: 'muted' });
        continue;
      }

      // Read-only check against the actual target group (allow if user is owner/mod in parent)
      const { rows: gsRows } = await dbQuery(
        `SELECT hg.is_read_only,
                (EXISTS(SELECT 1 FROM hangout_group_members m
                         WHERE m.group_id = $3 AND m.user_id = $2
                           AND m.role IN ('owner','mod'))) AS is_mod_or_owner
           FROM hangout_groups hg WHERE hg.id = $1`,
        [groupId, user.id, memberCheckId]
      );
      if (gsRows[0]?.is_read_only && !gsRows[0].is_mod_or_owner) {
        results.push({ groupId, status: 'skipped', reason: 'read_only' });
        continue;
      }

      const room = `hangout:${groupId}`;
      const { rows: msgRows } = await dbQuery(
        `INSERT INTO chat_messages
           (room, user_id, username, first_name, photo_url, content, message_type, meta)
         VALUES ($1, $2, $3, $4, $5, $6, 'post_card', $7::jsonb)
         RETURNING id, room, user_id, username, first_name, photo_url, content,
                   media_url, media_type, message_type, meta, created_at`,
        [room, user.id, senderUsername, senderFirstName, senderPhoto, content, JSON.stringify(meta)]
      );
      const msg = msgRows[0];

      await dbQuery('UPDATE hangout_groups SET last_activity_at = NOW() WHERE id = $1', [groupId]);

      if (io) io.to(room).emit('chat:message', msg);

      results.push({ groupId, status: 'sent', messageId: msg.id });
    } catch (err) {
      logger.error('sharePostToHangouts per-group failed', { groupId, error: err.message });
      results.push({ groupId, status: 'skipped', reason: 'server_error' });
    }
  }

  return res.json({ success: true, results });
};

// ── Translate a social post on-demand ─────────────────────────────────────────
// Cached per-post in social_posts.translations[lang] so repeated views of the
// same translation don't re-hit Grok.
// POST /api/webapp/social/posts/:postId/translate  body: { targetLang }
const SOCIAL_TRANSLATE_DAILY_LIMIT = 100;
const SOCIAL_TRANSLATE_MAX_LEN = 2000;

const translateSocialPost = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const postId = parsePostId(req, res); if (!postId) return;
  const rawLang = req.body?.targetLang;
  if (!rawLang || typeof rawLang !== 'string' || !/^[a-zA-Z]{2,5}$/.test(rawLang)) {
    return res.status(400).json({ error: 'Invalid targetLang' });
  }
  const targetLang = rawLang.trim();

  try {
    // Per-user daily rate limit — Grok isn't free.
    try {
      const { getRedis } = require('../../../config/redis');
      const redis = getRedis();
      if (redis) {
        const rateKey = `translate:daily:${user.id}`;
        const count = await redis.incr(rateKey);
        if (count === 1) await redis.expire(rateKey, 86400);
        if (count > SOCIAL_TRANSLATE_DAILY_LIMIT) {
          return res.status(429).json({ error: 'Daily translation limit reached' });
        }
      }
    } catch (rateErr) {
      logger.warn('translateSocialPost rate limit check failed (allowing)', { error: rateErr.message });
    }

    const { rows } = await dbQuery(
      `SELECT id, user_id, content, is_deleted, content_tier, translations
       FROM social_posts WHERE id = $1`,
      [postId]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Post not found' });
    const post = rows[0];

    if (post.is_deleted) return res.status(410).json({ error: 'Post deleted' });

    // Content-tier gate — mirrors the feed entitlement check.
    // Prevents free-tier users from using translate as a paywall bypass.
    const postTier = (post.content_tier || 'free').toLowerCase();
    const isExclusivePost = post.is_exclusive === true || postTier === 'prime';
    const isOwn = String(post.user_id) === String(user.id);
    if (isExclusivePost && !isOwn) {
      const EAS = require('../../../services/entitlementAccessService');
      const [cofounder, entitled] = await Promise.all([
        Promise.resolve(EAS.isPrimeCoFounder(user.id)),
        EAS.hasEntitlement(user.id, 'prime'),
      ]);
      if (!cofounder && !entitled) {
        return res.status(403).json({ error: 'Content locked' });
      }
    }

    if (!post.content || !post.content.trim()) {
      return res.status(400).json({ error: 'No text to translate' });
    }
    if (post.content.length > SOCIAL_TRANSLATE_MAX_LEN) {
      return res.status(413).json({ error: 'Post too long to translate' });
    }

    const cached = post.translations?.[targetLang];
    if (cached && typeof cached === 'string') {
      return res.json({ success: true, translatedText: cached, cached: true, targetLang });
    }

    const { translateText } = require('../../../services/grokService');
    const translated = await translateText(post.content, targetLang);

    await dbQuery(
      `UPDATE social_posts
       SET translations = jsonb_set(
         COALESCE(translations, '{}'::jsonb),
         ARRAY[$1],
         to_jsonb($2::text),
         true
       )
       WHERE id = $3`,
      [targetLang, translated, postId]
    );

    return res.json({ success: true, translatedText: translated, cached: false, targetLang });
  } catch (err) {
    logger.error('translateSocialPost error', { error: err.message, postId, targetLang });
    return res.status(500).json({ error: 'Failed to translate post' });
  }
};

module.exports = { getFeed, getHomeFeed, getWall, createPost, toggleLike, toggleHype, getHypers, deletePost, editPost, getReplies, postToMastodon, createPostWithMedia, createPostWithMultiMedia, getPublicProfile, bulkCreateVideos, getPost, getPublicPost, searchMentions, assignPostToChannel, unassignPostFromChannel, getHangoutFeed, dropToFeed, getUserHangoutActivity, getHashtagFeed, sharePostToHangouts, getTaggedIn, translateSocialPost };
