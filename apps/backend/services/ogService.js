'use strict';

/**
 * OG (Open Graph) Service
 * Fetches content metadata for Open Graph / Twitter Card meta tags.
 * All returned image/video URLs are absolute (https://pnptv.app prefix).
 * Results are cached in Redis with appropriate TTLs.
 */

const axios = require('axios');
const { query } = require('../config/postgres');
const { getRedis } = require('../config/redis');
const logger = require('../utils/logger');

const APP_BASE_URL = 'https://pnptv.app';
const DIRECTUS_URL = process.env.DIRECTUS_URL || 'http://directus:8055';

// Cache TTLs in seconds
const TTL_POST = 300;       // 5 min
const TTL_PROFILE = 300;    // 5 min
const TTL_STREAM = 60;      // 1 min — live data changes fast
const TTL_CMS = 1800;       // 30 min

/**
 * Ensure a URL is absolute. Relative paths (starting with /) get the app base prepended.
 */
const toAbsoluteUrl = (url) => {
  if (!url || typeof url !== 'string') return null;
  if (url.startsWith('http://') || url.startsWith('https://')) return url;
  if (url.startsWith('/')) return `${APP_BASE_URL}${url}`;
  return null;
};

/**
 * Truncate text to a maximum length, appending ellipsis if needed.
 */
const truncate = (text, max = 200) => {
  if (!text || typeof text !== 'string') return '';
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1)}\u2026`;
};

/**
 * Read from Redis cache. Returns null on miss or error.
 */
const cacheGet = async (key) => {
  try {
    const redis = getRedis();
    const raw = await redis.get(key);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (err) {
    logger.warn('ogService cacheGet error', { key, error: err.message });
    return null;
  }
};

/**
 * Write to Redis cache. Silently fails on error.
 */
const cacheSet = async (key, value, ttl) => {
  try {
    const redis = getRedis();
    await redis.set(key, JSON.stringify(value), 'EX', ttl);
  } catch (err) {
    logger.warn('ogService cacheSet error', { key, error: err.message });
  }
};

// ─── Default site OG ────────────────────────────────────────────────────────

const getDefaultOG = () => ({
  title: 'PNPtv! — Clouds & Slam Network',
  description: 'The queer PNP community streaming platform. Live streams, social posts, community hangouts, and creator content.',
  image: `${APP_BASE_URL}/og-image.png`,
  imageWidth: 1200,
  imageHeight: 630,
  url: APP_BASE_URL,
  type: 'website',
  video: null,
  videoType: null,
  videoWidth: null,
  videoHeight: null,
  twitterCard: 'summary_large_image',
  playerUrl: null,
});

// ─── Post OG ────────────────────────────────────────────────────────────────

const getPostOG = async (postId) => {
  const id = parseInt(postId, 10);
  if (!Number.isFinite(id) || id <= 0) return getDefaultOG();

  const cacheKey = `og:post:${id}`;
  const cached = await cacheGet(cacheKey);
  if (cached) return cached;

  try {
    const result = await query(
      `SELECT
         sp.id,
         sp.content,
         sp.media_url,
         sp.media_type,
         sp.media_urls,
         sp.video_thumbnail_url,
         u.username,
         u.first_name,
         u.photo_file_id AS author_photo
       FROM social_posts sp
       JOIN users u ON sp.user_id = u.id
       WHERE sp.id = $1
         AND sp.is_deleted = false
         AND (sp.is_exclusive IS NOT TRUE)`,
      [id]
    );

    if (!result.rows.length) return getDefaultOG();

    const post = result.rows[0];
    const authorName = post.first_name || post.username || 'PNPtv! user';
    const contentSnippet = truncate(post.content || '', 200);
    const title = `${authorName} on PNPtv!`;
    const description = contentSnippet || `View this post by ${authorName} on PNPtv!`;

    const isVideo = post.media_type === 'video';
    const isImage = post.media_type === 'image';

    // Resolve media — prefer video_thumbnail_url for poster, media_url for playback
    const rawMediaUrl = post.media_url || null;
    const rawThumbUrl = post.video_thumbnail_url || post.media_url || null;

    // For multi-media posts, use first item if media_url is empty
    let parsedMediaUrls = null;
    if (post.media_urls) {
      try {
        parsedMediaUrls = typeof post.media_urls === 'string'
          ? JSON.parse(post.media_urls)
          : post.media_urls;
      } catch (_) { /* ignore parse errors */ }
    }
    const firstMedia = parsedMediaUrls?.[0];
    const effectiveMediaUrl = rawMediaUrl || firstMedia?.url || null;
    const effectiveThumbUrl = rawThumbUrl || firstMedia?.url || null;

    const absoluteMediaUrl = toAbsoluteUrl(effectiveMediaUrl);
    const absoluteThumbUrl = toAbsoluteUrl(effectiveThumbUrl);
    const absoluteAuthorPhoto = toAbsoluteUrl(post.author_photo);

    let ogData;
    if (isVideo && absoluteMediaUrl) {
      // Detect MIME type from URL extension
      const ext = (absoluteMediaUrl.match(/\.(mp4|mov|webm|3gp|m4v)(\?|$)/i) || [])[1];
      const mimeMap = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', '3gp': 'video/3gpp', m4v: 'video/mp4' };
      const videoType = mimeMap[ext?.toLowerCase()] || 'video/mp4';

      ogData = {
        title,
        description,
        image: absoluteThumbUrl || absoluteAuthorPhoto || `${APP_BASE_URL}/og-image.png`,
        imageWidth: 1280,
        imageHeight: 720,
        imageAlt: title,
        url: `${APP_BASE_URL}/social/post/${id}`,
        type: 'video.other',
        video: absoluteMediaUrl,
        videoType,
        videoWidth: 1280,
        videoHeight: 720,
        twitterCard: 'player',
        playerUrl: `${APP_BASE_URL}/og/player/${id}`,
      };
    } else if (isImage && absoluteMediaUrl) {
      ogData = {
        title,
        description,
        image: absoluteMediaUrl,
        imageWidth: 1200,
        imageHeight: 630,
        imageAlt: title,
        url: `${APP_BASE_URL}/social/post/${id}`,
        type: 'article',
        video: null,
        videoType: null,
        videoWidth: null,
        videoHeight: null,
        twitterCard: 'summary_large_image',
        playerUrl: null,
      };
    } else {
      ogData = {
        title,
        description,
        image: absoluteAuthorPhoto || `${APP_BASE_URL}/og-image.png`,
        imageWidth: 1200,
        imageHeight: 630,
        imageAlt: title,
        url: `${APP_BASE_URL}/social/post/${id}`,
        type: 'article',
        video: null,
        videoType: null,
        videoWidth: null,
        videoHeight: null,
        twitterCard: 'summary',
        playerUrl: null,
      };
    }

    await cacheSet(cacheKey, ogData, TTL_POST);
    return ogData;
  } catch (err) {
    logger.error('ogService.getPostOG error', { postId, error: err.message });
    return getDefaultOG();
  }
};

// ─── Profile OG ─────────────────────────────────────────────────────────────

const getProfileOG = async (userId) => {
  if (!userId) return getDefaultOG();

  const cacheKey = `og:profile:${String(userId).toLowerCase()}`;
  const cached = await cacheGet(cacheKey);
  if (cached) return cached;

  try {
    // Support numeric ID, UUID, or username
    const isNumericOrUuid = /^\d+$/.test(userId)
      || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId);

    let result;
    if (isNumericOrUuid) {
      result = await query(
        `SELECT id, username, first_name, bio, photo_file_id, cover_url FROM users WHERE id = $1 LIMIT 1`,
        [userId]
      );
    } else {
      result = await query(
        `SELECT id, username, first_name, bio, photo_file_id, cover_url FROM users WHERE lower(username) = lower($1) LIMIT 1`,
        [userId]
      );
    }

    if (!result.rows.length) return getDefaultOG();

    const user = result.rows[0];
    const handle = user.username || user.first_name || 'member';
    const title = `@${handle} — PNPtv! Clouds & Slam Network!`;
    const description = truncate(user.bio || 'PNPtv! Clouds & Slam Network!', 200);
    const cover = toAbsoluteUrl(user.cover_url);
    const avatar = toAbsoluteUrl(user.photo_file_id);
    const image = cover || avatar || `${APP_BASE_URL}/og-image.png`;
    const useCover = !!(cover);

    const resolvedId = user.username || user.id;
    const ogData = {
      title,
      description,
      image,
      imageWidth: useCover ? 1200 : 400,
      imageHeight: useCover ? 420 : 400,
      imageAlt: `${user.username || user.first_name}'s profile photo`,
      url: `${APP_BASE_URL}/profile/${user.id}`,
      type: 'profile',
      video: null,
      videoType: null,
      videoWidth: null,
      videoHeight: null,
      twitterCard: useCover ? 'summary_large_image' : 'summary',
      playerUrl: null,
    };

    await cacheSet(cacheKey, ogData, TTL_PROFILE);
    return ogData;
  } catch (err) {
    logger.error('ogService.getProfileOG error', { userId, error: err.message });
    return getDefaultOG();
  }
};

// ─── Stream OG ───────────────────────────────────────────────────────────────

const getStreamOG = async (streamId) => {
  if (!streamId) return getDefaultOG();

  const cacheKey = `og:stream:${streamId}`;
  const cached = await cacheGet(cacheKey);
  if (cached) return cached;

  try {
    // Query users table for assigned live channel (Restreamer architecture)
    const result = await query(
      `SELECT
         u.id,
         u.username,
         u.first_name,
         u.photo_file_id,
         u.live_channel
       FROM users u
       WHERE u.id = $1 OR u.username = $1 OR u.live_channel = $1
       LIMIT 1`,
      [streamId]
    );

    const RESTREAMER_PUBLIC_URL = process.env.RESTREAMER_PUBLIC_URL || 'https://live.pnptv.app';

    if (result.rows.length) {
      const user = result.rows[0];
      const displayName = user.first_name || user.username || 'PNPtv! Live';
      const channelRef = user.live_channel;
      const streamUrl = channelRef
        ? `${RESTREAMER_PUBLIC_URL}/memfs/${channelRef}.m3u8`
        : null;
      // Route the snapshot through the /api/og/snapshot proxy so upstream 401s
      // (Restreamer public URL requires auth) and offline creators degrade to
      // the profile photo instead of a broken image on Twitter/Telegram/etc.
      const thumbUrl = channelRef
        ? `${APP_BASE_URL}/api/og/snapshot/${channelRef}.jpg`
        : toAbsoluteUrl(user.photo_file_id) || `${APP_BASE_URL}/og-image.png`;

      // Prefer the creator-set stream title/description from Redis, fall back
      // to a generic "<name> is LIVE" line. Matches the pattern used in
      // ogPrerender middleware so both entry points produce the same card.
      let metaTitle = null;
      let metaDescription = null;
      try {
        const { getRedis } = require('../config/redis');
        const redis = getRedis();
        const raw = channelRef ? await redis.get(`stream:meta:${channelRef}`) : null;
        if (raw) {
          const meta = JSON.parse(raw);
          if (meta.title) metaTitle = meta.title;
          if (meta.description) metaDescription = meta.description;
        }
      } catch (_) { /* meta is best-effort */ }

      const ogData = {
        title: metaTitle || `🔴 ${displayName} is LIVE — Real Models. Real Clouds.`,
        description: metaDescription || `Watch ${displayName} stream live on PNPtv! Real models, real clouds. Join now 🌫️🔞 — pnptv.app`,
        image: thumbUrl,
        imageWidth: 1280,
        imageHeight: 720,
        url: `${APP_BASE_URL}/live/${streamId}`,
        type: 'video.other',
        video: streamUrl,
        videoType: streamUrl ? 'application/x-mpegURL' : null,
        videoWidth: 1280,
        videoHeight: 720,
        twitterCard: streamUrl ? 'player' : 'summary_large_image',
        playerUrl: streamUrl ? `${APP_BASE_URL.replace('app.', 'api.')}/og/player/${streamId}` : null,
      };

      await cacheSet(cacheKey, ogData, TTL_STREAM);
      return ogData;
    }

    // Fallback: generic live stream OG
    const ogData = {
      title: 'Live Stream on PNPtv!',
      description: 'Watch live streams on PNPtv! — Clouds & Slam Network',
      image: `${APP_BASE_URL}/og-image.png`,
      imageWidth: 1280,
      imageHeight: 720,
      url: `${APP_BASE_URL}/live/${streamId}`,
      type: 'video.other',
      video: null,
      videoType: null,
      videoWidth: 1280,
      videoHeight: 720,
      twitterCard: 'summary_large_image',
      playerUrl: null,
    };

    await cacheSet(cacheKey, ogData, TTL_STREAM);
    return ogData;
  } catch (err) {
    logger.error('ogService.getStreamOG error', { streamId, error: err.message });
    return getDefaultOG();
  }
};

// ─── CMS Page OG ─────────────────────────────────────────────────────────────

const getCmsPageOG = async (slug) => {
  if (!slug) return getDefaultOG();
  if (!/^[a-z0-9-]{1,100}$/.test(slug)) return getDefaultOG();

  const cacheKey = `og:cms:${slug}`;
  const cached = await cacheGet(cacheKey);
  if (cached) return cached;

  try {
    const directusUrl = `${DIRECTUS_URL}/items/pages?filter[slug][_eq]=${encodeURIComponent(slug)}&fields=title,description,content,image&limit=1`;
    const response = await axios.get(directusUrl, { timeout: 5000 });
    const page = response.data?.data?.[0];

    if (!page) {
      // Return a reasonable default for known legal pages
      const pageTitle = slug
        .replace(/-/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase());
      const ogData = {
        title: `${pageTitle} — PNPtv!`,
        description: `${pageTitle} for PNPtv! — Clouds & Slam Network`,
        image: `${APP_BASE_URL}/og-image.png`,
        imageWidth: 1200,
        imageHeight: 630,
        url: `${APP_BASE_URL}/${slug}`,
        type: 'website',
        video: null,
        videoType: null,
        videoWidth: null,
        videoHeight: null,
        twitterCard: 'summary',
        playerUrl: null,
      };
      await cacheSet(cacheKey, ogData, TTL_CMS);
      return ogData;
    }

    const rawDescription = page.description
      || (page.content ? page.content.replace(/<[^>]+>/g, ' ') : '')
      || '';

    const ogData = {
      title: page.title ? `${page.title} — PNPtv!` : 'PNPtv! — Clouds & Slam Network',
      description: truncate(rawDescription, 200) || 'PNPtv! — Clouds & Slam Network',
      image: toAbsoluteUrl(page.image) || `${APP_BASE_URL}/og-image.png`,
      imageWidth: 1200,
      imageHeight: 630,
      url: `${APP_BASE_URL}/${slug}`,
      type: 'website',
      video: null,
      videoType: null,
      videoWidth: null,
      videoHeight: null,
      twitterCard: 'summary',
      playerUrl: null,
    };

    await cacheSet(cacheKey, ogData, TTL_CMS);
    return ogData;
  } catch (err) {
    logger.error('ogService.getCmsPageOG error', { slug, error: err.message });
    // Non-fatal — return a generic page OG
    const pageTitle = slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    return {
      title: `${pageTitle} — PNPtv!`,
      description: `${pageTitle} for PNPtv! — Clouds & Slam Network`,
      image: `${APP_BASE_URL}/og-image.png`,
      imageWidth: 1200,
      imageHeight: 630,
      url: `${APP_BASE_URL}/${slug}`,
      type: 'website',
      video: null,
      videoType: null,
      videoWidth: null,
      videoHeight: null,
      twitterCard: 'summary',
      playerUrl: null,
    };
  }
};

// ─── Channels OG ──────────────────────────────────────────────────────────────

const getChannelsOG = () => ({
  title: 'PNP Channels — PNPtv!',
  description: 'Browse creator channels on PNPtv! Discover exclusive content, live streams, and your favorite creators.',
  image: `${APP_BASE_URL}/og-image.png`,
  imageWidth: 1200,
  imageHeight: 630,
  url: `${APP_BASE_URL}/channels`,
  type: 'website',
  video: null,
  videoType: null,
  videoWidth: null,
  videoHeight: null,
  twitterCard: 'summary_large_image',
  playerUrl: null,
});

// ─── Video Preview OG (generic PNP branding for X sharing) ───────────────────

const getVideoPreviewOG = async (postId) => {
  const id = parseInt(postId, 10);
  if (!Number.isFinite(id) || id <= 0) return getDefaultOG();

  const cacheKey = `og:vpreview:${id}`;
  const cached = await cacheGet(cacheKey);
  if (cached) return cached;

  try {
    // Join users so we can build a post-specific, author-aware title.
    // Also pull x_username so we can emit twitter:creator.
    // PRIME channel content is intentionally previewable for marketing —
    // the video itself stays entitlement-gated, but the OG card needs to
    // render so social shares drive sign-ups. Other exclusive (per-creator)
    // content stays excluded from preview.
    const result = await query(
      `SELECT sp.id, sp.user_id, sp.content, sp.media_url, sp.media_type, sp.media_urls,
              sp.video_thumbnail_url, sp.video_title, sp.video_description, sp.created_at,
              u.username, u.first_name, u.x_username
       FROM social_posts sp
       JOIN users u ON sp.user_id = u.id
       WHERE sp.id = $1
         AND sp.is_deleted = false
         AND (sp.is_exclusive IS NOT TRUE OR sp.channel_id = 5)`,
      [id]
    );

    if (!result.rows.length) return getDefaultOG();

    const post = result.rows[0];
    const isVideo = post.media_type === 'video';
    const rawMediaUrl = post.media_url || null;
    const rawThumbUrl = post.video_thumbnail_url || null;

    let parsedMediaUrls = null;
    if (post.media_urls) {
      try {
        parsedMediaUrls = typeof post.media_urls === 'string'
          ? JSON.parse(post.media_urls)
          : post.media_urls;
      } catch (_) { /* ignore */ }
    }
    const firstMedia = parsedMediaUrls?.[0];
    const effectiveMediaUrl = rawMediaUrl || firstMedia?.url || null;
    const effectiveThumbUrl = rawThumbUrl || firstMedia?.thumbnail_url || null;

    const absoluteMediaUrl = toAbsoluteUrl(effectiveMediaUrl);
    const absoluteThumbUrl = toAbsoluteUrl(effectiveThumbUrl);

    // Build post-specific title + description so X renders the card with the
    // actual post metadata (author, content) instead of generic branding.
    const authorName = post.first_name || post.username || 'PNPtv! user';
    const handle = post.username ? `@${post.username}` : '';
    const postTitle = post.video_title ? truncate(post.video_title, 70) : null;
    const title = postTitle
      ? `${postTitle} — ${authorName} on PNPtv!`
      : (handle
          ? `${authorName} (${handle}) on PNPtv!`
          : `${authorName} on PNPtv!`);
    const contentSnippet = truncate((post.video_description || post.content || '').trim(), 200);
    const description = contentSnippet
      || `Watch ${authorName}'s latest post on PNPtv! — the queer PNP community streaming platform.`;

    // Canonical slug for the URL — matches buildShareUrl logic
    const slugify = (str) => {
      if (!str) return '';
      return str.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-').replace(/-+/g, '-')
        .slice(0, 60).replace(/-$/, '');
    };
    const titleSlug = slugify(post.video_title || '');
    const canonicalUrl = titleSlug
      ? `${APP_BASE_URL}/v/${id}/${titleSlug}`
      : `${APP_BASE_URL}/v/${id}`;

    const createdAtIso = post.created_at ? new Date(post.created_at).toISOString() : null;
    const creatorXHandle = post.x_username || null;
    const authorProfileUrl = post.username
      ? `${APP_BASE_URL}/profile/${post.username}`
      : `${APP_BASE_URL}`;

    let ogData;
    if (isVideo && absoluteMediaUrl) {
      const ext = (absoluteMediaUrl.match(/\.(mp4|mov|webm|3gp|m4v)(\?|$)/i) || [])[1];
      const mimeMap = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', '3gp': 'video/3gpp', m4v: 'video/mp4' };
      const videoType = mimeMap[ext?.toLowerCase()] || 'video/mp4';

      ogData = {
        title,
        description,
        image: absoluteThumbUrl || `${APP_BASE_URL}/og-image.png`,
        imageWidth: 1280,
        imageHeight: 720,
        imageAlt: title,
        url: canonicalUrl,
        type: 'video.other',
        // og:video tags kept for Facebook / Telegram / iMessage inline preview.
        video: absoluteMediaUrl,
        videoType,
        videoWidth: 1280,
        videoHeight: 720,
        // X-card: render as static "card below the native video" when shared
        // from the webapp (xShareController uploads the actual MP4 as a media
        // attachment, so a player-card here would compete with the native
        // video and X would drop one of them). Sharing the URL alone (no
        // attached video) still gets a rich large-image preview with title
        // + description — that's the desired layout per the 2026-06-27 brief.
        twitterCard: 'summary_large_image',
        playerUrl: null,
        // Extra fields for JSON-LD + twitter:creator
        createdAt: createdAtIso,
        videoDuration: null, // no duration column in social_posts
        creatorXHandle,
        authorName,
        authorUsername: post.username || null,
        authorProfileUrl,
        thumbnailUrl: absoluteThumbUrl || `${APP_BASE_URL}/og-image.png`,
        contentSnippet,
      };
    } else {
      // Image or text post — still use the preview page
      ogData = {
        title,
        description,
        image: absoluteThumbUrl || toAbsoluteUrl(effectiveMediaUrl) || `${APP_BASE_URL}/og-image.png`,
        imageWidth: 1200,
        imageHeight: 630,
        imageAlt: title,
        url: canonicalUrl,
        type: 'website',
        video: null,
        videoType: null,
        videoWidth: null,
        videoHeight: null,
        twitterCard: 'summary_large_image',
        playerUrl: null,
        // Extra fields
        createdAt: createdAtIso,
        videoDuration: null,
        creatorXHandle,
        authorName,
        authorUsername: post.username || null,
        authorProfileUrl,
        thumbnailUrl: absoluteThumbUrl || toAbsoluteUrl(effectiveMediaUrl) || `${APP_BASE_URL}/og-image.png`,
        contentSnippet,
      };
    }

    await cacheSet(cacheKey, ogData, TTL_POST);
    return ogData;
  } catch (err) {
    logger.error('ogService.getVideoPreviewOG error', { postId, error: err.message });
    return getDefaultOG();
  }
};

// ─── Main Stage OG (the always-on community video room) ────────────────────
const getMainStageOG = () => ({
  title: '🔴 LIVE on PNPtv! Main Stage',
  description: 'Drop into the always-on community video room. Real guys, real PNP, every night. Members only — join at pnptv.app/join.',
  image: `${APP_BASE_URL}/og-image.png`,
  imageWidth: 1200,
  imageHeight: 630,
  url: `${APP_BASE_URL}/main-stage`,
  type: 'video.other',
  video: null,
  videoType: null,
  videoWidth: null,
  videoHeight: null,
  twitterCard: 'summary_large_image',
  playerUrl: null,
});

// ─── Hangout OG ────────────────────────────────────────────────────────────
const getHangoutOG = async (hangoutId) => {
  const id = parseInt(hangoutId, 10);
  if (!Number.isFinite(id) || id <= 0) return getDefaultOG();

  const cacheKey = `og:hangout:${id}`;
  const cached = await cacheGet(cacheKey);
  if (cached) return cached;

  try {
    const result = await query(
      `SELECT id, name, description, avatar_url, is_public, is_main
         FROM hangout_groups
        WHERE id = $1
        LIMIT 1`,
      [id]
    );
    if (!result.rows.length) return getDefaultOG();
    const row = result.rows[0];
    if (!row.is_public && !row.is_main) {
      // Private hangout — don't leak any data via OG
      return getDefaultOG();
    }

    const name = (row.name || 'PNPtv! Hangout').slice(0, 100);
    const desc = (row.description || 'Live video hangout for PNP guys. Drop in.').replace(/\s+/g, ' ').trim().slice(0, 280)
      || 'Live video hangout for PNP guys. Drop in.';
    const image = row.avatar_url
      ? (row.avatar_url.startsWith('http') ? row.avatar_url : `${APP_BASE_URL}${row.avatar_url}`)
      : `${APP_BASE_URL}/og-image.png`;

    const og = {
      title: `🎥 ${name} — PNPtv! Hangout`,
      description: `${desc} Members only — join at pnptv.app/join.`,
      image,
      imageWidth: 1200,
      imageHeight: 630,
      url: `${APP_BASE_URL}/h/${id}`,
      type: 'video.other',
      video: null,
      videoType: null,
      videoWidth: null,
      videoHeight: null,
      twitterCard: 'summary_large_image',
      playerUrl: null,
    };
    await cacheSet(cacheKey, og, 300); // 5 min cache
    return og;
  } catch (err) {
    logger.error('ogService.getHangoutOG error', { hangoutId: id, error: err.message });
    return getDefaultOG();
  }
};

// ─── Branded stream card compositing ────────────────────────────────────────
// Composites a stream snapshot with the PNPtv logo, a LIVE badge, and the
// "REAL MODELS. REAL CLOUDS." tagline. Requires sharp (already a dep).

const LOGO_PATH = '/app/apps/public/logo.png';
const CARD_W = 1280;
const CARD_H = 720;

function _escSvg(str) {
  if (!str) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function _buildOverlaySvg(displayName) {
  const name = _escSvg((displayName || 'Creator').slice(0, 40));
  return `<svg width="${CARD_W}" height="${CARD_H}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="grad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="black" stop-opacity="0"/>
      <stop offset="60%" stop-color="black" stop-opacity="0.92"/>
    </linearGradient>
  </defs>
  <!-- Bottom gradient band -->
  <rect x="0" y="${CARD_H * 0.42}" width="${CARD_W}" height="${CARD_H * 0.58}" fill="url(#grad)"/>
  <!-- Top-left logo placeholder (actual logo composited separately) -->
  <!-- LIVE badge top-right -->
  <rect x="${CARD_W - 130}" y="16" width="112" height="40" rx="8" fill="#C62828"/>
  <circle cx="${CARD_W - 115}" cy="36" r="7" fill="white" opacity="0.95"/>
  <text x="${CARD_W - 100}" y="44" font-family="Arial Black, Arial, Helvetica, sans-serif" font-weight="900" font-size="21" fill="white">LIVE</text>
  <!-- Tagline -->
  <text x="${CARD_W / 2}" y="${CARD_H - 90}" text-anchor="middle" font-family="Arial Black, Arial, Helvetica, sans-serif" font-weight="900" font-size="40" fill="white" letter-spacing="3">REAL MODELS. REAL CLOUDS.</text>
  <!-- Creator + URL line -->
  <text x="${CARD_W / 2}" y="${CARD_H - 40}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="26" fill="rgba(255,255,255,0.82)">${name} is LIVE · pnptv.app</text>
</svg>`;
}

/**
 * Build a branded JPEG card from a raw snapshot buffer.
 * Returns the composite JPEG as a Buffer, or null on error.
 */
const buildBrandedStreamCard = async (snapshotBuffer, displayName) => {
  try {
    const sharp = require('sharp');
    const logoBuffer = await sharp(LOGO_PATH).resize(80, 80).png().toBuffer();
    const svgBuffer = Buffer.from(_buildOverlaySvg(displayName));

    return await sharp(snapshotBuffer)
      .resize(CARD_W, CARD_H, { fit: 'cover', position: 'centre' })
      .composite([
        { input: svgBuffer, top: 0, left: 0 },
        { input: logoBuffer, top: 16, left: 18 },
      ])
      .jpeg({ quality: 88 })
      .toBuffer();
  } catch (err) {
    logger.warn('ogService.buildBrandedStreamCard error', { error: err.message });
    return null;
  }
};

/**
 * Fetch a live stream snapshot from Restreamer and return a branded JPEG Buffer.
 * Falls back: Restreamer → creator profile photo → null.
 *
 * @param {string} channelRef  e.g. "pnptv-santino"
 * @param {string} displayName  Creator display name for text overlay
 * @returns {Promise<Buffer|null>}
 */
const fetchAndBrandStreamSnapshot = async (channelRef, displayName) => {
  const RESTREAMER_URL = (process.env.RESTREAMER_URL || 'http://restreamer:8080').replace(/\/$/, '');
  let rawBuffer = null;

  try {
    const restreamerService = require('./restreamerService');
    const token = await restreamerService.getToken().catch(() => null);
    const resp = await axios.get(`${RESTREAMER_URL}/memfs/${channelRef}.jpg`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      responseType: 'arraybuffer',
      timeout: 4000,
      validateStatus: () => true,
    });
    if (resp.status === 200 && resp.data && resp.data.length > 500) {
      rawBuffer = Buffer.from(resp.data);
    }
  } catch (_) { /* fall through to profile photo */ }

  if (!rawBuffer) {
    try {
      const result = await query(
        `SELECT photo_file_id FROM users WHERE live_channel = $1 OR username = $1 LIMIT 1`,
        [channelRef]
      );
      const photo = result.rows[0]?.photo_file_id;
      if (photo) {
        const photoUrl = photo.startsWith('http') ? photo : `${APP_BASE_URL}${photo.startsWith('/') ? '' : '/'}${photo}`;
        const resp = await axios.get(photoUrl, { responseType: 'arraybuffer', timeout: 5000, validateStatus: () => true });
        if (resp.status === 200 && resp.data && resp.data.length > 100) {
          rawBuffer = Buffer.from(resp.data);
        }
      }
    } catch (_) { /* no fallback available */ }
  }

  if (!rawBuffer) return null;
  return buildBrandedStreamCard(rawBuffer, displayName);
};

module.exports = {
  getPostOG,
  getProfileOG,
  getStreamOG,
  getCmsPageOG,
  getDefaultOG,
  getChannelsOG,
  getVideoPreviewOG,
  getMainStageOG,
  getHangoutOG,
  buildBrandedStreamCard,
  fetchAndBrandStreamSnapshot,
};
