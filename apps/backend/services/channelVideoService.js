'use strict';
/**
 * channelVideoService — universal "upload a video to my channel" pipeline.
 *
 * Replaces the admin-only /admin/prime-videos/upload flow for non-admin
 * creators. Each creator who owns a creator_channels row (or is in the
 * collaborators array) can:
 *
 *   1. uploadVideo()       → POST file to Directus, INSERT channel_videos (status=processing)
 *   2. aiTitle/aiDesc/aiTags → Grok-assisted metadata generation, stored on the row
 *   3. updateVideo()       → patch title/description/tags pre-publish
 *   4. publishVideo()      → generate 3s GIF via ffmpeg, create promo social_post,
 *                            mark status=published. GIF failures fall back to JPG.
 *   5. deleteVideo()       → soft-delete + tombstone the promo post
 *
 * Per-channel access_type ('free'|'subscription'|'prime'|'paid') is captured in
 * the promo post's `metadata` JSON so the frontend renders the right CTA per
 * viewer state without further DB writes.
 *
 * Storage: Directus (matches existing prime_videos pipeline). FK to
 * creator_channels handled in DB; FK to the file lives in Directus by uuid.
 */

const path = require('path');
const fs = require('fs/promises');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const axios = require('axios');
const FormData = require('form-data');
const { query, getPool } = require('../config/postgres');
const { getRedis } = require('../config/redis');
const grokService = require('./grokService');
const logger = require('../utils/logger');
const EntitlementAccessService = require('./entitlementAccessService');
const creatorGeoBlockService = require('./creatorGeoBlockService');
const muxService = require('./muxService');

// Local storage for channel videos — avoids Directus dependency
const CHANNEL_VIDEOS_DIR = path.join(__dirname, '../../../public/uploads/channels');

// Store the relative path (not the absolute URL) so the stream route's
// `startsWith('/uploads/')` branch handles it uniformly. The route-side
// fallback at routes.js still accepts legacy absolute `https://pnptv.app/uploads/`
// values for rows written before 2026-11-12.
function _channelVideoUrl(filename) {
  return `/uploads/channels/${filename}`;
}

async function _getVideoDurationSec(filePath) {
  return new Promise((resolve) => {
    const ff = spawn('ffprobe', [
      '-v', 'quiet', '-print_format', 'json', '-show_streams', filePath,
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    ff.stdout.on('data', (d) => { out += d; });
    ff.on('close', () => {
      try {
        const j = JSON.parse(out);
        const stream = j.streams?.find((s) => s.codec_type === 'video');
        const dur = stream?.duration ? Math.round(parseFloat(stream.duration)) : null;
        resolve(dur);
      } catch { resolve(null); }
    });
    ff.on('error', () => resolve(null));
  });
}

// ── Directus helpers ─────────────────────────────────────────────────────────

function directusBaseUrl() {
  return (
    process.env.DIRECTUS_URL ||
    process.env.DIRECTUS_INTERNAL_URL ||
    'http://directus:8055'
  ).replace(/\/$/, '');
}
function directusHeaders() {
  return {
    Authorization: `Bearer ${process.env.DIRECTUS_ADMIN_TOKEN}`,
  };
}
function directusFileUrl(fileId) {
  // Public CDN URL the SPA uses.
  return `https://cms.pnptv.app/assets/${fileId}`;
}
function directusThumbUrl(_fileId) {
  // The cms /video-thumb/ extension serves pre-generated poster JPGs, but the
  // generator never populated /directus/uploads/_thumbs so every request 404s.
  // Return null so the frontend shows the video element's own poster fallback
  // instead of a broken image. Callers with a Mux playback id should build
  // `https://image.mux.com/<id>/thumbnail.jpg` themselves.
  return null;
}

// ── Per-creator Directus folder helpers ───────────────────────────────────────
// Each creator's channel videos land in Directus under "Creators/creator-<id>/".
// Matches the folder structure used by cmsCreatorController for CMS uploads.

const _creatorFolderCache = new Map(); // uploaderId → folderId
let _creatorsParentFolderIdPromise = null;

async function _getOrCreateCreatorsParentFolder() {
  if (_creatorsParentFolderIdPromise) return _creatorsParentFolderIdPromise;
  _creatorsParentFolderIdPromise = (async () => {
    const res = await axios.get(`${directusBaseUrl()}/folders`, {
      headers: directusHeaders(),
      params: { filter: JSON.stringify({ name: { _eq: 'Creators' }, parent: { _null: true } }), limit: 1 },
    });
    const found = res.data?.data?.[0];
    if (found) return found.id;
    const created = await axios.post(`${directusBaseUrl()}/folders`, { name: 'Creators' }, { headers: directusHeaders() });
    return created.data?.data?.id;
  })().catch((err) => { _creatorsParentFolderIdPromise = null; throw err; });
  return _creatorsParentFolderIdPromise;
}

async function _getOrCreateCreatorFolder(uploaderId) {
  const cached = _creatorFolderCache.get(uploaderId);
  if (cached) return cached;
  const parentId = await _getOrCreateCreatorsParentFolder();
  const folderName = `creator-${uploaderId}`;
  const listRes = await axios.get(`${directusBaseUrl()}/folders`, {
    headers: directusHeaders(),
    params: { filter: JSON.stringify({ name: { _eq: folderName }, parent: { _eq: parentId } }), limit: 1 },
  });
  let folderId = listRes.data?.data?.[0]?.id;
  if (!folderId) {
    const cr = await axios.post(`${directusBaseUrl()}/folders`, { name: folderName, parent: parentId }, { headers: directusHeaders() });
    folderId = cr.data?.data?.id;
  }
  if (folderId) _creatorFolderCache.set(uploaderId, folderId);
  return folderId;
}

// ── Tag taxonomy used by Grok suggestSafeTags ────────────────────────────────
//
// Bounded taxonomy keeps the LLM honest: it can only pick tags the platform
// already knows how to filter / surface. Operators can extend this list
// (and reload the bot) without DB migrations.

const TAG_TAXONOMY = [
  // cast size
  'solo', 'duo', 'group', 'orgy',
  // experience level
  'amateur', 'professional',
  // body type / age
  'twink', 'bear', 'daddy', 'jock', 'otter', 'muscle', 'chub',
  // ethnicity
  'latino', 'black', 'asian', 'white', 'mixed',
  // substance play
  'clouds', 'party', 'sober',
  // sex type
  'breeding', 'raw', 'condom', 'oral', 'rim',
  // kink & fetish
  'leather', 'gear', 'bdsm', 's&m', 'bondage', 'sex-slave', 'golden-shower',
  'fisting', 'spanking', 'foot', 'spit', 'watersports', 'pig-play',
  // style
  'roleplay', 'voyeur', 'exhibition', 'outdoor', 'public',
  // format
  'live', 'recorded', 'show', 'private',
];

// ── Ownership check ─────────────────────────────────────────────────────────

const STORAGE_CAP_BYTES = Number(process.env.MAX_STORAGE_BYTES_PER_CREATOR) || 26843545600;

async function getStorageQuota(uploaderId) {
  const { rows } = await query(
    `SELECT COALESCE(SUM(filesize_bytes), 0)::bigint AS used, COUNT(*)::int AS videos
       FROM channel_videos
      WHERE uploader_id = $1 AND status <> 'removed'`,
    [String(uploaderId)]
  );
  const used = Number(rows[0]?.used || 0);
  return {
    usedBytes: used,
    capBytes: STORAGE_CAP_BYTES,
    remainingBytes: Math.max(0, STORAGE_CAP_BYTES - used),
    videoCount: Number(rows[0]?.videos || 0),
  };
}

async function assertStorageCapacity(uploaderId, incomingBytes) {
  const q = await getStorageQuota(uploaderId);
  if (q.usedBytes + Number(incomingBytes || 0) > q.capBytes) {
    const err = new Error('Storage quota exceeded for this creator');
    err.code = 'STORAGE_QUOTA_EXCEEDED';
    err.status = 413;
    err.details = { usedBytes: q.usedBytes, capBytes: q.capBytes, remainingBytes: q.remainingBytes, incomingBytes: Number(incomingBytes || 0) };
    throw err;
  }
  return q;
}

/**
 * Returns the creator_channels row if user can manage it (owner, collaborator,
 * or platform admin). Throws ChannelOwnershipError otherwise.
 */
async function loadOwnedChannel(channelId, userId, isAdmin = false) {
  const r = await query(
    `SELECT * FROM creator_channels WHERE id = $1 AND is_active = true`,
    [channelId]
  );
  const ch = r.rows[0];
  if (!ch) {
    const e = new Error('Channel not found');
    e.code = 'CHANNEL_NOT_FOUND';
    e.status = 404;
    throw e;
  }
  if (isAdmin) return ch;
  if (String(ch.creator_id) === String(userId)) return ch;
  const collab = Array.isArray(ch.collaborators) ? ch.collaborators : [];
  if (collab.map(String).includes(String(userId))) return ch;
  const e = new Error('You are not a manager of this channel');
  e.code = 'CHANNEL_NOT_OWNED';
  e.status = 403;
  throw e;
}

async function loadOwnedVideo(videoId, userId, isAdmin = false) {
  const r = await query(
    `SELECT cv.*, cc.creator_id AS channel_creator_id, cc.collaborators AS channel_collaborators
       FROM channel_videos cv
       JOIN creator_channels cc ON cc.id = cv.channel_id
      WHERE cv.id = $1`,
    [videoId]
  );
  const v = r.rows[0];
  if (!v) {
    const e = new Error('Video not found');
    e.code = 'VIDEO_NOT_FOUND';
    e.status = 404;
    throw e;
  }
  if (isAdmin) return v;
  if (String(v.uploader_id) === String(userId)) return v;
  if (String(v.channel_creator_id) === String(userId)) return v;
  const collab = Array.isArray(v.channel_collaborators) ? v.channel_collaborators : [];
  if (collab.map(String).includes(String(userId))) return v;
  const e = new Error('You cannot manage this video');
  e.code = 'VIDEO_NOT_OWNED';
  e.status = 403;
  throw e;
}

// ── Upload ──────────────────────────────────────────────────────────────────

/**
 * Store the video locally (public/uploads/channels/) then create a channel_videos
 * row in status='processing'. No longer depends on Directus — Directus was an
 * unreliable middleman (memory-leak crashes) that blocked every upload when down.
 */
async function uploadVideo({ channelId, uploaderId, isAdmin, file, title }) {
  const channel = await loadOwnedChannel(channelId, uploaderId, isAdmin);

  // Step 1 — copy assembled file to local uploads dir
  await fs.mkdir(CHANNEL_VIDEOS_DIR, { recursive: true });
  const ext = path.extname(file.originalname || 'video.mp4').toLowerCase() || '.mp4';
  const slug = crypto.randomBytes(6).toString('hex');
  const filename = `ch-vid-${channelId}-${Date.now()}-${slug}${ext}`;
  const destPath = path.join(CHANNEL_VIDEOS_DIR, filename);
  try {
    if (file.path) {
      await require('fs').promises.rename(file.path, destPath).catch(async () => {
        // rename fails across devices (e.g. /tmp → /opt) — fall back to copy+unlink
        await require('fs').promises.copyFile(file.path, destPath);
        await require('fs').promises.unlink(file.path).catch(() => {});
      });
    } else if (file.buffer) {
      await fs.writeFile(destPath, file.buffer);
    } else {
      const e = new Error('No file data provided');
      e.code = 'FILE_STORAGE_FAILED';
      e.status = 400;
      throw e;
    }
  } catch (err) {
    logger.error('channel_videos: local file storage failed', { channelId, error: err.message });
    const e = new Error(`File storage failed: ${err.message}`);
    e.code = 'FILE_STORAGE_FAILED';
    e.status = 502;
    throw e;
  }
  const videoUrl = _channelVideoUrl(filename);

  // Step 2 — extract duration and confirm filesize from disk
  const [durationSec, stat] = await Promise.all([
    _getVideoDurationSec(destPath),
    fs.stat(destPath).catch(() => null),
  ]);
  const filesizeBytes = stat?.size || file.size || null;

  // Step 3 — generate thumbnail from the stored file
  const thumbFilename = `${filename}_thumb.jpg`;
  const thumbPath = path.join(CHANNEL_VIDEOS_DIR, thumbFilename);
  let thumbnailUrl = null;
  await new Promise((resolve) => {
    const ff = spawn('nice', ['-n', '19', 'ffmpeg', '-loglevel', 'error', '-y',
      '-ss', '3', '-i', destPath, '-frames:v', '1',
      '-vf', 'scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2',
      thumbPath,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    ff.on('error', resolve);
    ff.on('close', resolve);
  }).catch(() => {});
  const thumbExists = await fs.stat(thumbPath).then(() => true).catch(() => false);
  if (thumbExists) thumbnailUrl = _channelVideoUrl(thumbFilename);

  // Step 4 — insert row (directus_file_id stays null for locally-stored videos)
  const fallbackTitle = (title || file.originalname || 'Untitled').slice(0, 255);
  const inserted = await query(
    `INSERT INTO channel_videos
        (channel_id, uploader_id, title, duration_sec,
         filesize_bytes, thumbnail_url, video_url, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'processing')
     RETURNING *`,
    [channel.id, uploaderId, fallbackTitle, durationSec, filesizeBytes, thumbnailUrl, videoUrl]
  );

  return shapeForApi(inserted.rows[0], channel);
}

// ── AI helpers ──────────────────────────────────────────────────────────────

async function aiTitle({ videoId, userId, isAdmin }) {
  const v = await loadOwnedVideo(videoId, userId, isAdmin);
  // Build a prompt from whatever the human has written + filename
  const prompt =
    (v.title && v.title !== 'Untitled' ? v.title + '. ' : '') +
    (v.description ? v.description : '') +
    (v.tags?.length ? ' Tags: ' + v.tags.join(', ') : '');
  const text = await grokService.generateSafeVideoTitle({
    prompt: prompt.trim() || 'A new video uploaded to a creator channel.',
  });
  await query(
    `UPDATE channel_videos
        SET title = $2,
            ai_generated_meta = ai_generated_meta || '{"title": "ai"}'::jsonb
      WHERE id = $1`,
    [videoId, text.slice(0, 255)]
  );
  return { title: text };
}

async function aiDescription({ videoId, userId, isAdmin }) {
  const v = await loadOwnedVideo(videoId, userId, isAdmin);
  const text = await grokService.generateImprovedVideoDescription({
    title: v.title || '',
    currentDescription: v.description || '',
    tags: v.tags || [],
  });
  await query(
    `UPDATE channel_videos
        SET description = $2,
            ai_generated_meta = ai_generated_meta || '{"description": "ai"}'::jsonb
      WHERE id = $1`,
    [videoId, text]
  );
  return { description: text };
}

async function aiTags({ videoId, userId, isAdmin }) {
  const v = await loadOwnedVideo(videoId, userId, isAdmin);
  const prompt = (v.title || '') + ' ' + (v.description || '');
  const tags = await grokService.suggestSafeTags({
    prompt: prompt.trim() || 'a creator video',
    taxonomy: TAG_TAXONOMY,
  });
  await query(
    `UPDATE channel_videos
        SET tags = $2,
            ai_generated_meta = ai_generated_meta || '{"tags": "ai"}'::jsonb
      WHERE id = $1`,
    [videoId, tags]
  );
  return { tags };
}

// ── Edit ────────────────────────────────────────────────────────────────────

async function updateVideo({ videoId, userId, isAdmin, fields }) {
  const v = await loadOwnedVideo(videoId, userId, isAdmin);
  if (v.status === 'removed') {
    const e = new Error('Video has been removed');
    e.code = 'VIDEO_REMOVED';
    e.status = 410;
    throw e;
  }
  const sets = [];
  const params = [videoId];
  // Track which fields the human edits (for ai_generated_meta delta)
  const humanizedFields = {};
  if (typeof fields.title === 'string') {
    params.push(fields.title.slice(0, 255));
    sets.push(`title = $${params.length}`);
    humanizedFields.title = 'human';
  }
  if (typeof fields.description === 'string' || fields.description === null) {
    params.push(fields.description);
    sets.push(`description = $${params.length}`);
    if (fields.description) humanizedFields.description = 'human';
  }
  if (Array.isArray(fields.tags)) {
    const cleanTags = fields.tags
      .map((t) => String(t).trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 8);
    params.push(cleanTags);
    sets.push(`tags = $${params.length}::text[]`);
    if (cleanTags.length) humanizedFields.tags = 'human';
  }
  // status: non-admin creators may only move a video back to 'draft'.
  // Setting status='published' via PATCH would bypass publishVideo() — which
  // generates the GIF, creates the promo post, and enforces the title requirement.
  // Admins retain full status control (processing → published/failed/removed etc.).
  if (typeof fields.status === 'string') {
    if (isAdmin && ['published', 'draft', 'processing', 'failed', 'removed'].includes(fields.status)) {
      params.push(fields.status);
      sets.push(`status = $${params.length}`);
    } else if (!isAdmin && fields.status === 'draft') {
      // Creators can retract a published video back to draft
      params.push('draft');
      sets.push(`status = $${params.length}`);
    }
    // Any other status value from a non-admin is silently ignored.
  }
  // is_featured — creators curate their own "Featured Videos" row on their
  // public profile (capped at 5); admins remain uncapped for platform curation.
  if (typeof fields.is_featured === 'boolean') {
    if (fields.is_featured && !isAdmin) {
      const { rows: featCountRows } = await query(
        `SELECT count(*)::int AS n
           FROM channel_videos cv
           JOIN creator_channels cc ON cc.id = cv.channel_id
          WHERE cc.creator_id = $1 AND cv.is_featured = true AND cv.id != $2`,
        [v.channel_creator_id, videoId]
      );
      if ((featCountRows[0]?.n ?? 0) >= 5) {
        const e = new Error('You can only feature up to 5 videos');
        e.code = 'FEATURED_LIMIT_REACHED';
        e.status = 422;
        throw e;
      }
    }
    params.push(fields.is_featured);
    sets.push(`is_featured = $${params.length}`);
  }
  if (typeof fields.post_to_feed === 'boolean') {
    params.push(fields.post_to_feed);
    sets.push(`post_to_feed = $${params.length}`);
  }
  if (sets.length === 0) return shapeForApi(v);
  if (Object.keys(humanizedFields).length) {
    params.push(JSON.stringify(humanizedFields));
    sets.push(`ai_generated_meta = ai_generated_meta || $${params.length}::jsonb`);
  }
  const updated = await query(
    `UPDATE channel_videos SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
    params
  );
  return shapeForApi(updated.rows[0]);
}

// ── Publish ─────────────────────────────────────────────────────────────────

// ── Broadcast fan-out (fire-and-forget) ─────────────────────────────────────

// ── Auto-announce to @PNPTelevision (X) — consented creators, free content only ─
// Rate-limit: max 1 X post per creator per hour. Silently skipped if the creator
// hasn't opted in via /creators/documentation → "Let PNPtv announce my new content".
const PNPTV_X_ACCOUNT_ID = process.env.PNPTV_X_ACCOUNT_ID || '450eba46-9a7f-46ca-a0dd-7e4ecd5ab1d4';
const PNPTV_X_RATE_LIMIT_TTL = 60 * 60; // 1 hour

// Fire-and-forget analytics logger — never blocks a broadcast.
async function logBroadcastEvent(fields) {
  try {
    await query(
      `INSERT INTO broadcast_events
         (creator_id, content_type, content_ref, promo_post_id, channel, target, status, reason, error_message)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        String(fields.creatorId || ''),
        fields.contentType || 'video',
        fields.contentRef != null ? String(fields.contentRef) : null,
        fields.promoPostId ?? null,
        fields.channel,
        fields.target ?? null,
        fields.status,
        fields.reason ?? null,
        fields.errorMessage ?? null,
      ]
    );
  } catch (err) {
    logger.warn('logBroadcastEvent: insert failed', { channel: fields.channel, error: err.message });
  }
}

async function announceVideoOnX({ videoId, promoPostId, creatorId, creatorUsername, title, thumbnailUrl, gifUrl, accessType, tags }) {
  const eventBase = { creatorId, contentType: 'video', contentRef: videoId, promoPostId, channel: 'x', target: '@PNPTelevision' };
  try {
    // Consent covers every video the creator publishes (paid, subscription, free
    // alike). Deep-link goes to the creator's public profile /c/{username}, so
    // paid content itself is never exposed — just a "come explore" invite.
    const { rows } = await query(
      `SELECT pnptv_announce_consent, x_username FROM users WHERE id = $1`,
      [String(creatorId)]
    );
    if (!rows[0]?.pnptv_announce_consent) {
      void logBroadcastEvent({ ...eventBase, status: 'skipped', reason: 'no-consent' });
      return { skipped: true, reason: 'no-consent' };
    }
    // Strict validation before interpolating into tweet text — a stored value
    // containing newlines or URLs would inject rogue content into every post.
    // X handles are ≤15 chars in practice, but allow up to 50 to be lenient.
    const rawHandle = rows[0]?.x_username ? String(rows[0].x_username).replace(/^@/, '').trim() : null;
    const creatorXHandle = rawHandle && /^[A-Za-z0-9_]{1,50}$/.test(rawHandle) ? rawHandle : null;

    const redis = getRedis();
    const rlKey = `pnp:auto-announce:x:rl:creator:${creatorId}`;
    const rlAcquired = await redis.set(rlKey, '1', 'EX', PNPTV_X_RATE_LIMIT_TTL, 'NX');
    if (rlAcquired === null) {
      logger.info('announceVideoOnX: rate-limited', { creatorId, videoId });
      void logBroadcastEvent({ ...eventBase, status: 'skipped', reason: 'rate-limited' });
      return { skipped: true, reason: 'rate-limited' };
    }

    const appUrl = (process.env.APP_PUBLIC_URL || 'https://pnptv.app').replace(/\/$/, '');
    // Deep-link to the creator's profile so followers grow the creator directly.
    // /c/{username} is the canonical creator profile page (router.tsx:772).
    const shareUrl = creatorUsername ? `${appUrl}/c/${encodeURIComponent(creatorUsername)}` : `${appUrl}/channels`;
    const handle = creatorUsername ? `@${creatorUsername}` : 'a PNPtv! creator';
    // Cross-platform tag: PNPtv @-mention (grows their X presence) + our handle
    const xHandleTag = creatorXHandle ? ` (X: @${creatorXHandle})` : '';
    const safeTitle = (title || '').toString().trim().slice(0, 140);

    // Smart hashtags from the creator-chosen or AI-tagged tags list. Falls back
    // to defaults inside deriveHashtags when tags[] is empty.
    const XPS = require('./xPostService');
    const smartHashtags = XPS.deriveHashtags(Array.isArray(tags) ? tags : [], 3);

    // Bilingual, brand-tight — EN line, ES line, hashtags. OG card carries the visuals.
    const text = safeTitle
      ? `🎬 New drop — ${handle}${xHandleTag}: ${safeTitle}\n🎬 Nuevo — ${handle} acaba de subir\n\n${shareUrl}\n\n${smartHashtags} #PNPtv`
      : `🎬 ${handle}${xHandleTag} just dropped new content on PNPtv!\n🎬 ${handle} tiene contenido nuevo en PNPtv!\n\n${shareUrl}\n\n${smartHashtags} #PNPtv`;

    const mediaUrl = gifUrl || thumbnailUrl || null;

    const XPostService = require('./xPostService');
    const result = await XPostService.sendPostNow({
      accountId: PNPTV_X_ACCOUNT_ID,
      adminId: null,
      adminUsername: 'pnptv-auto-announce',
      text,
      mediaUrl,
    });

    logger.info('announceVideoOnX: posted', { videoId, creatorId, xPostId: result.postId, shareUrl });
    void logBroadcastEvent({ ...eventBase, status: 'sent' });
    return { posted: true, postId: result.postId };
  } catch (err) {
    try { await getRedis().del(`pnp:auto-announce:x:rl:creator:${creatorId}`); } catch { /* ignore */ }
    logger.warn('announceVideoOnX: failed', { videoId, creatorId, error: err.message });
    void logBroadcastEvent({ ...eventBase, status: 'failed', errorMessage: err.message });
    return { error: err.message };
  }
}

// Post the announcement to every active Telegram group the bot admins.
// Skipped when creator has not consented. Uses inline "Watch" button linking
// to /v/<promoPostId> so Telegram renders the OG preview card.
async function announceVideoToTelegramGroups({ videoId, promoPostId, creatorId, creatorUsername, title, thumbnailUrl, gifUrl, accessType }) {
  const eventBase = { creatorId, contentType: 'video', contentRef: videoId, promoPostId, channel: 'telegram_group' };
  try {
    // Consent covers every video (paid + free). Deep-link is /c/{username} —
    // paid content itself is never exposed, only an invitation to explore.
    const { rows: consentRows } = await query(
      `SELECT pnptv_announce_consent FROM users WHERE id = $1`,
      [String(creatorId)]
    );
    if (!consentRows[0]?.pnptv_announce_consent) {
      void logBroadcastEvent({ ...eventBase, target: '*', status: 'skipped', reason: 'no-consent' });
      return { skipped: true, reason: 'no-consent' };
    }

    const { rows: groups } = await query(
      `SELECT telegram_group_id, name FROM community_groups
        WHERE is_active = TRUE
          AND telegram_group_id IS NOT NULL
          AND telegram_group_id NOT LIKE '-100123456789%'`
    );
    if (!groups.length) {
      void logBroadcastEvent({ ...eventBase, target: '*', status: 'skipped', reason: 'no-groups' });
      return { skipped: true, reason: 'no-groups' };
    }

    let botInstance;
    try {
      const { getBotInstance } = require('../bot/core/bot');
      botInstance = getBotInstance();
    } catch (err) {
      logger.warn('announceVideoToTelegramGroups: cannot resolve bot instance', { videoId, error: err.message });
      void logBroadcastEvent({ ...eventBase, target: '*', status: 'failed', errorMessage: err.message });
      return { error: 'no-bot' };
    }
    if (!botInstance?.telegram) {
      void logBroadcastEvent({ ...eventBase, target: '*', status: 'failed', errorMessage: 'no-bot' });
      return { error: 'no-bot' };
    }

    const appUrl = (process.env.APP_PUBLIC_URL || 'https://pnptv.app').replace(/\/$/, '');
    // Deep-link to creator profile so the tap grows the creator, not a single video.
    const shareUrl = creatorUsername ? `${appUrl}/c/${encodeURIComponent(creatorUsername)}` : `${appUrl}/channels`;
    const handle = creatorUsername ? `@${creatorUsername}` : 'un creador';
    const safeTitle = (title || '').toString().trim().slice(0, 160);
    // Bilingual — ES first (LatAm-heavy audience), EN below
    const captionEs = safeTitle
      ? `🎬 <b>Nuevo drop de ${escapeHtml(handle)}</b>\n${escapeHtml(safeTitle)}\n\n🎬 <i>New drop from ${escapeHtml(handle)}</i>\n\n👇`
      : `🎬 <b>${escapeHtml(handle)} acaba de subir contenido nuevo</b>\n\n🎬 <i>${escapeHtml(handle)} just dropped new content on PNPtv!</i>\n\n👇`;

    const keyboard = {
      inline_keyboard: [[{ text: '▶️ Ver ahora / Watch now', url: shareUrl }]],
    };

    const photoUrl = thumbnailUrl || gifUrl || null;

    let sent = 0;
    for (const g of groups) {
      try {
        if (photoUrl) {
          await botInstance.telegram.sendPhoto(g.telegram_group_id, photoUrl, {
            caption: captionEs, parse_mode: 'HTML', reply_markup: keyboard,
          });
        } else {
          await botInstance.telegram.sendMessage(g.telegram_group_id, captionEs, {
            parse_mode: 'HTML', reply_markup: keyboard,
            link_preview_options: { prefer_large_media: true },
          });
        }
        sent++;
        void logBroadcastEvent({ ...eventBase, target: g.telegram_group_id, status: 'sent' });
      } catch (err) {
        logger.warn('announceVideoToTelegramGroups: send failed', {
          videoId, chatId: g.telegram_group_id, groupName: g.name, code: err.code, description: err.description || err.message,
        });
        void logBroadcastEvent({
          ...eventBase, target: g.telegram_group_id, status: 'failed',
          errorMessage: `${err.code || ''} ${err.description || err.message}`.trim(),
        });
      }
      await new Promise((r) => setTimeout(r, 60));
    }

    logger.info('announceVideoToTelegramGroups: broadcast complete', { videoId, total: groups.length, sent });
    return { posted: true, groupsAttempted: groups.length, sent };
  } catch (err) {
    logger.warn('announceVideoToTelegramGroups: failed', { videoId, error: err.message });
    void logBroadcastEvent({ ...eventBase, target: '*', status: 'failed', errorMessage: err.message });
    return { error: err.message };
  }
}


function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function broadcastNewVideo({ videoId, channelId, channelSlug, creatorId, title, description, thumbnailUrl, gifUrl }) {
  const redis = getRedis();
  const dedupKey = `pnp:video:notified:${videoId}`;
  const alreadySent = await redis.set(dedupKey, '1', 'EX', 86400, 'NX');
  if (alreadySent === null) return; // already broadcast

  const appUrl = (process.env.APP_PUBLIC_URL || 'https://pnptv.app').replace(/\/$/, '');
  // Deep-link to the specific channel so free/non-entitled viewers land on
  // the "Unlock everything, go PRIME" paywall instead of the generic hub.
  const watchUrl = channelSlug ? `${appUrl}/channels?channel=${encodeURIComponent(channelSlug)}` : `${appUrl}/channels`;
  const previewUrl = gifUrl || thumbnailUrl;
  const descSnippet = description ? description.slice(0, 100) + (description.length > 100 ? '…' : '') : '';

  // Load followers of this creator — includes free tier so they get the
  // upgrade-CTA push; the paywall at /channels?channel=<slug> blocks playback.
  let followers = [];
  try {
    const { rows } = await query(
      `SELECT u.id, u.telegram, u.email, u.first_name, u.username, u.language,
              u.country,
              u.notification_preferences
         FROM user_follows uf
         JOIN users u ON u.id = uf.follower_id
        WHERE uf.following_id = $1
          AND u.tier != 'banned'
        LIMIT 3000`,
      [String(creatorId)]
    );
    followers = rows;
  } catch (err) {
    logger.warn('broadcastNewVideo: failed to load followers', { creatorId, error: err.message });
    return;
  }

  // Creator geo-block: skip followers whose country is in the creator's excluded list.
  // We use the stored users.country field (IP-based lookups are not available at broadcast time).
  try {
    const excludedCountries = await creatorGeoBlockService.getExcludedCountries(String(creatorId));
    if (excludedCountries.length > 0) {
      followers = followers.filter(f => !excludedCountries.includes(f.country));
    }
  } catch { /* non-fatal — if lookup fails, deliver to all */ }

  // ── Telegram DMs — opt-in only ────────────────────────────────────────────
  // Followers who have BOTH linked Telegram AND ticked
  // notification_preferences.creator_new_content.bot receive a DM.
  // Users default to bot:false so nothing is sent until they opt in.
  const shareUrl = watchUrl; // for promo linking use the /v/<promo_post_id> supplied by caller in future
  const escapeMd = (s) => String(s).replace(/[_*[\]()~`>#+=|{}.!\\-]/g, '\\$&');
  const dmOptedIn = followers.filter((f) => {
    if (!f.telegram) return false;
    const prefs = f.notification_preferences;
    return prefs?.creator_new_content?.bot === true;
  });

  if (dmOptedIn.length > 0) {
    try {
      const { getBotInstance } = require('../bot/core/bot');
      const bot = getBotInstance();
      if (bot?.telegram) {
        const safeTitle = escapeMd(title || '');
        const safeSnippet = descSnippet ? escapeMd(descSnippet) + '\n\n' : '';
        // Bilingual DM — ES top, EN bottom, watch button
        const tgMessage =
          `🎬 *Nuevo video de un creador que sigues\\!*\n${safeTitle}\n${safeSnippet}` +
          `🎬 _New video from a creator you follow_\n\n` +
          `👉 [Ver ahora / Watch now](${shareUrl})`;
        let sentDm = 0;
        for (const f of dmOptedIn) {
          try {
            await bot.telegram.sendMessage(f.telegram, tgMessage, { parse_mode: 'MarkdownV2' });
            sentDm++;
            void logBroadcastEvent({ creatorId, contentType: 'video', contentRef: videoId, channel: 'telegram_dm', target: String(f.id), status: 'sent' });
          } catch (err) {
            if (err.code !== 403 && err.code !== 400) {
              logger.warn('broadcastNewVideo: tg DM failed', { telegram: f.telegram, code: err.code });
            }
            void logBroadcastEvent({ creatorId, contentType: 'video', contentRef: videoId, channel: 'telegram_dm', target: String(f.id), status: 'failed', errorMessage: `${err.code || ''}` });
          }
          await new Promise((r) => setTimeout(r, 60));
        }
        logger.info('broadcastNewVideo: telegram DMs sent', { videoId, optedIn: dmOptedIn.length, sent: sentDm });
      }
    } catch (err) {
      logger.warn('broadcastNewVideo: telegram fan-out failed', { videoId, error: err.message });
    }
  }

  // ── Push notifications ────────────────────────────────────────────────────
  try {
    const PushNotificationService = require('./pushNotificationService');
    const pushUserIds = followers.map((f) => f.id);
    if (pushUserIds.length > 0) {
      await PushNotificationService.sendToUsers(pushUserIds, {
        title: `🎬 Nuevo video: ${title}`,
        body: descSnippet || 'Ver en PNP Channels →',
        url: watchUrl,
        tag: `channel-video-${videoId || Date.now()}`,
        image: previewUrl || undefined,
      }, { notifType: 'new_content' });
    }
    logger.info('broadcastNewVideo: push notifications queued', { videoId, count: pushUserIds.length });
  } catch (err) {
    logger.warn('broadcastNewVideo: push notifications failed', { videoId, error: err.message });
  }

  // ── Email ─────────────────────────────────────────────────────────────────
  try {
    const emailService = require('./emailservice');
    const emailFollowers = followers.filter((f) => f.email);
    if (emailFollowers.length > 0) {
      await emailService.sendBroadcastEmails(emailFollowers, {
        subjectEn: `🎬 New video: ${title}`,
        subjectEs: `🎬 Nuevo video: ${title}`,
        messageEn: `A new video has been published on PNP Channels!\n\n**${title}**\n\n${descSnippet}\n\n[Watch now →](${watchUrl})`,
        messageEs: `¡Nuevo video en PNP Channels!\n\n**${title}**\n\n${descSnippet}\n\n[Ver ahora →](${watchUrl})`,
        mediaUrl: previewUrl || null,
        buttons: [{ labelEn: 'Watch now →', labelEs: 'Ver ahora →', url: watchUrl }],
        preheaderEn: `New on PNP Channels: ${title}`,
        preheaderEs: `Nuevo en PNP Channels: ${title}`,
      });
    }
    logger.info('broadcastNewVideo: emails sent', { videoId, count: emailFollowers.length });
  } catch (err) {
    logger.warn('broadcastNewVideo: email broadcast failed', { videoId, error: err.message });
  }
}

/**
 * Mark the video published. When post_to_feed is true (default), creates a
 * promo post on the official PNPtv! account and broadcasts to channel
 * followers (Telegram DM / push / email). When false, the video is published
 * silently into the channel only — no feed post, no broadcast. The GIF is
 * always generated as the channel-page hover preview.
 */
async function publishVideo({ videoId, userId, isAdmin }) {
  const v = await loadOwnedVideo(videoId, userId, isAdmin);
  if (v.status === 'published') {
    return shapeForApi(v); // idempotent
  }
  if (v.status === 'removed') {
    const e = new Error('Cannot publish a removed video');
    e.code = 'VIDEO_REMOVED';
    e.status = 410;
    throw e;
  }
  if (!v.title || v.title.trim() === '' || v.title === 'Untitled') {
    const e = new Error('Title is required to publish');
    e.code = 'TITLE_REQUIRED';
    e.status = 400;
    throw e;
  }

  if (v.mux_upload_id && v.mux_status !== 'ready') {
    const e = new Error('Video is still processing. Please wait a moment and try again.');
    e.code = 'MUX_NOT_READY';
    e.status = 409;
    throw e;
  }

  // Pre-publication review (card-network rules): creators' videos publish only
  // after a moderator approves. Approval calls back here with isAdmin = true.
  if (!isAdmin) {
    const contentReviewService = require('./contentReviewService');
    const review = await contentReviewService.submitChannelVideo(videoId, v.uploader_id);
    if (review.status !== 'approved') {
      return { ...shapeForApi(v), review_status: review.status };
    }
  }

  const ch = (await query(
    `SELECT cc.*, u.username AS creator_username, u.first_name AS creator_first_name
       FROM creator_channels cc
       JOIN users u ON u.id = cc.creator_id
      WHERE cc.id = $1`,
    [v.channel_id]
  )).rows[0];

  const creatorUser = (await query(
    `SELECT photo_file_id FROM users WHERE id = $1`,
    [ch.creator_id]
  )).rows[0];

  let gifUrl = null;
  if (v.directus_file_id) {
    try {
      gifUrl = await Promise.race([
        generateGifFromVideo(v.directus_file_id, v.duration_sec),
        new Promise((_, reject) => setTimeout(() => reject(new Error('GIF generation timed out')), 60_000)),
      ]);
    } catch (err) {
      logger.warn('channel_videos: GIF generation failed, falling back to static JPG', {
        videoId, channelId: v.channel_id, error: err.message,
      });
      gifUrl = null;
    }
  }

  await query(
    `UPDATE channel_videos
        SET status = 'published', gif_url = $2
      WHERE id = $1`,
    [videoId, gifUrl]
  );

  let final = (await query(`SELECT * FROM channel_videos WHERE id = $1`, [videoId])).rows[0];

  // Honor the creator's "announce on social feed" toggle (default true).
  // Gates BOTH the promo post AND the follower broadcast below.
  const shouldAnnounce = final.post_to_feed !== false;

  // Create promo post on the official PNPtv! account, linked to the channel so it
  // appears both in the channel's Posts section AND in the general feed/profile wall.
  const OFFICIAL_USER_ID = '8552451957';
  try {
    const previewUrl = final.gif_url || final.thumbnail_url;
    if (shouldAnnounce && previewUrl && !final.promo_post_id) {
      const appUrl = (process.env.APP_PUBLIC_URL || 'https://pnptv.app').replace(/\/$/, '');
      const directusBase = (process.env.DIRECTUS_PUBLIC_URL || 'https://cms.pnptv.app').replace(/\/$/, '');
      const statsRow = (await query(
        `SELECT
           (SELECT COUNT(*) FROM channel_videos cv2
              JOIN creator_channels cc2 ON cv2.channel_id = cc2.id
              WHERE cc2.creator_id = $1 AND cv2.status = 'published') AS video_count,
           (SELECT COUNT(*) FROM social_posts
              WHERE user_id = $1 AND is_exclusive = true AND is_deleted = false) AS exclusive_photo_count`,
        [ch.creator_id]
      )).rows[0] || { video_count: 0, exclusive_photo_count: 0 };
      const promoContent = [
        `🔥 @${ch.creator_username} acaba de subir contenido exclusivo`,
        `📹 ${statsRow.video_count} videos · 📸 ${statsRow.exclusive_photo_count} fotos exclusivas`,
        `💎 Suscríbete y accede a TODO — canal + perfil incluidos`,
      ].filter(Boolean).join('\n').slice(0, 1000);
      const metadata = {
        kind: 'channel_promo',
        channel_id: ch.id,
        channel_slug: ch.slug ?? '',
        channel_name: ch.name ?? '',
        creator_id: ch.creator_id ?? '',
        creator_username: ch.creator_username ?? null,
        access_type: ch.access_type ?? 'subscription',
        price_usd: null,
        video_id: videoId,
        video_directus_id: final.directus_file_id ?? '',
        video_url: final.mux_playback_id
          ? muxService.getPlaybackUrl(final.mux_playback_id)
          : (final.directus_file_id ? `${directusBase}/assets/${final.directus_file_id}` : ''),
        has_animated_gif: !!(final.gif_url),
      };
      // Promo posts are always public (is_exclusive=false, content_tier='free') so
      // all logged-in users see the teaser in the feed. The CTA card gates the
      // actual video behind the channel's access_type. Marking the post exclusive
      // would prevent even creators (who hold pnp-member, not PRIME) from seeing it.
      // Include video_title/video_description so the /v/<postId> OG preview
      // renders the actual video title in social-share cards (X, Telegram).
      const promoInsert = await query(
        `INSERT INTO social_posts
           (user_id, content, media_url, media_type, metadata, is_exclusive,
            content_tier, channel_id, video_title, video_description, video_thumbnail_url, created_at)
         VALUES ($1, $2, $3, 'image', $4, false, 'free', $5, $6, $7, $8, NOW())
         RETURNING id`,
        [
          OFFICIAL_USER_ID, promoContent, creatorUser?.photo_file_id || previewUrl, JSON.stringify(metadata),
          ch.id,
          (final.title || '').toString().slice(0, 200) || null,
          (final.description || '').toString().slice(0, 2000) || null,
          final.thumbnail_url || null,
        ]
      );
      const promoPostId = promoInsert.rows[0]?.id ?? null;
      if (promoPostId) {
        await query(`UPDATE channel_videos SET promo_post_id = $2 WHERE id = $1`, [videoId, promoPostId]);
        final = { ...final, promo_post_id: promoPostId };
        // Creator's own X auto-post (opt-in via users.x_auto_post_video)
        setImmediate(() => {
          const XPS = require('./xPostService');
          const vidTitle = (final.title || '').toString().trim();
          const vidHook = vidTitle ? `New drop: ${vidTitle.slice(0, 120)}` : 'New drop';
          XPS.postCreatorEvent({
            userId: ch.creator_id,
            eventType: 'video',
            text: `${vidHook} → https://pnptv.app/v/${promoPostId}`,
            dedupKey: `xautopost:video:${videoId}`,
            dedupTtl: 86400,
          }).catch(() => {});
        });
        // Sync post_count on the channel
        await query(
          `UPDATE creator_channels SET post_count = (SELECT COUNT(*) FROM social_posts WHERE channel_id = $1 AND is_deleted = false) WHERE id = $1`,
          [ch.id]
        ).catch(() => {});
        // Tag channel creator + any tagged_creator_ids in post_mentions.
        // Also fire tag_post notifications so tagged creators know their video
        // was promoted — with channel_video_id in metadata so the UI can link
        // back to the actual video, not just the promo post wrapper.
        const rawTaggedIds = [ch.creator_id, ...(final.tagged_creator_ids || [])].filter(Boolean);
        const uniqueRaw = [...new Set(rawTaggedIds)];
        // Filter out deleted users so their names never appear in post content or mentions.
        const { rows: activeTagRows } = await query(
          `SELECT id FROM users WHERE id = ANY($1::bigint[]) AND (is_deleted IS NOT TRUE)`,
          [uniqueRaw]
        ).catch(() => ({ rows: uniqueRaw.map(id => ({ id })) }));
        const uniqueTagged = activeTagRows.map(r => r.id);
        let NotificationEmitter = null;
        try { NotificationEmitter = require('./notificationEmitter'); } catch { /* ignore */ }
        for (const uid of uniqueTagged) {
          await query(
            `INSERT INTO post_mentions (post_id, mentioned_user_id, mentioner_id, mention_type) VALUES ($1, $2, $3, 'tag') ON CONFLICT DO NOTHING`,
            [promoPostId, uid, OFFICIAL_USER_ID]
          ).catch(() => {});
          if (NotificationEmitter && String(uid) !== String(OFFICIAL_USER_ID)) {
            try {
              await NotificationEmitter.emit({
                type: 'tag_post',
                category: 'social',
                priority: 'normal',
                actorId: OFFICIAL_USER_ID,
                targetUserId: uid,
                entityType: 'post',
                entityId: String(promoPostId),
                message: `@pnptv tagged you in a channel promo`,
                metadata: {
                  post_id: promoPostId,
                  original_kind: 'channel_promo',
                  channel_video_id: videoId,
                  channel_id: ch.id,
                },
              });
            } catch (emitErr) {
              logger.warn('channel_videos: tag notification emit failed (non-fatal)', { videoId, uid, error: emitErr.message });
            }
          }
        }
      }
    }
  } catch (err) {
    logger.warn('channel_videos: promo post creation failed (non-fatal)', { videoId, error: err.message });
  }

  // Creator's own promo post — always created on publish; uses animated GIF if
  // available, falls back to the static thumbnail so no video is left post-less.
  const creatorPostMedia = gifUrl || final.thumbnail_url || null;
  if (creatorPostMedia && !final.creator_promo_post_id) {
    try {
      const directusBase2 = (process.env.DIRECTUS_PUBLIC_URL || 'https://cms.pnptv.app').replace(/\/$/, '');
      const rawDesc2 = (final.description || '').trim();
      const creatorContent = [
        `🎬 ${final.title}`,
        rawDesc2 ? rawDesc2.slice(0, 120) + (rawDesc2.length > 120 ? '…' : '') : null,
        `🔒 Exclusivo para suscriptores`,
      ].filter(Boolean).join('\n\n').slice(0, 800);

      const creatorMetadata = {
        kind: 'channel_promo',
        channel_id: ch.id,
        channel_slug: ch.slug ?? '',
        channel_name: ch.name ?? '',
        creator_id: ch.creator_id ?? '',
        creator_username: ch.creator_username ?? null,
        access_type: ch.access_type ?? 'subscription',
        price_usd: null,
        video_id: videoId,
        video_directus_id: final.directus_file_id ?? '',
        video_url: final.mux_playback_id
          ? muxService.getPlaybackUrl(final.mux_playback_id)
          : (final.directus_file_id ? `${directusBase2}/assets/${final.directus_file_id}` : ''),
        has_animated_gif: !!gifUrl,
        is_creator_post: true,
      };

      const creatorPromoInsert = await query(
        `INSERT INTO social_posts
           (user_id, content, media_url, media_type, metadata, is_exclusive,
            content_tier, channel_id, video_title, video_description, video_thumbnail_url, created_at)
         VALUES ($1, $2, $3, 'image', $4, false, 'free', $5, $6, $7, $8, NOW())
         RETURNING id`,
        [
          String(ch.creator_id), creatorContent, creatorPostMedia, JSON.stringify(creatorMetadata),
          ch.id,
          (final.title || '').toString().slice(0, 200) || null,
          (final.description || '').toString().slice(0, 2000) || null,
          final.thumbnail_url || null,
        ]
      );
      const creatorPromoPostId = creatorPromoInsert.rows[0]?.id ?? null;
      if (creatorPromoPostId) {
        await query(
          `UPDATE channel_videos SET creator_promo_post_id = $2 WHERE id = $1`,
          [videoId, creatorPromoPostId]
        );
        // Update creator_channels post_count (covers both @pnptv and creator posts)
        await query(
          `UPDATE creator_channels SET post_count = (SELECT COUNT(*) FROM social_posts WHERE channel_id = $1 AND is_deleted = false) WHERE id = $1`,
          [ch.id]
        ).catch(() => {});
      }
    } catch (creatorPromoErr) {
      logger.warn('channel_videos: creator promo post creation failed (non-fatal)', {
        videoId, error: creatorPromoErr.message,
      });
    }
  }

  // ── Hangout announcement — post system message to linked hangout ──────────
  if (ch.hangout_group_id && shouldAnnounce) {
    try {
      const appUrl = (process.env.APP_PUBLIC_URL || 'https://pnptv.app').replace(/\/$/, '');
      const previewUrl = final.gif_url || final.thumbnail_url;
      const descSnippet = (final.description || '').trim().slice(0, 120);
      const announcementContent = [
        `🎬 Nuevo video en el canal: **${final.title}**`,
        descSnippet || null,
        `▶️ Ver ahora → ${appUrl}/channels${ch.slug ? `?channel=${ch.slug}` : ''}`,
      ].filter(Boolean).join('\n\n');

      const insertResult = await query(
        `INSERT INTO chat_messages (room, user_id, username, first_name, photo_url, content, reply_to_id)
         VALUES ($1, $2, 'pnptv', 'PNPtv! News', NULL, $3, NULL)
         RETURNING id, room, user_id, username, first_name, content, created_at`,
        [`hangout:${ch.hangout_group_id}`, '8552451957', announcementContent]
      );

      if (previewUrl && insertResult.rows[0]) {
        await query(
          `UPDATE chat_messages SET media_url = $1, media_type = 'image' WHERE id = $2`,
          [previewUrl, insertResult.rows[0].id]
        );
      }

      try {
        const { getBotInstance } = require('../bot/core/bot');
        const botApp = getBotInstance();
        const io = botApp?.io;
        if (io) {
          const msg = insertResult.rows[0];
          io.to(`hangout:${ch.hangout_group_id}`).emit('hangout:message', {
            id: msg.id,
            room: msg.room,
            user_id: msg.user_id,
            username: 'pnptv',
            first_name: 'PNPtv! News',
            photo_url: null,
            content: announcementContent,
            media_url: previewUrl || null,
            media_type: previewUrl ? 'image' : null,
            media_mime: null,
            media_thumb_url: null,
            media_width: null,
            media_height: null,
            media_metadata: null,
            reply_to_id: null,
            created_at: msg.created_at,
            is_deleted: false,
            message_type: 'text',
            meta: null,
            reactions: [],
          });
        }
      } catch (_) { /* socket emit is non-critical */ }

      logger.info('channelVideoService: hangout announcement posted', {
        videoId, hangoutGroupId: ch.hangout_group_id, channelId: ch.id,
      });
    } catch (err) {
      logger.warn('channelVideoService: hangout announcement failed (non-fatal)', {
        videoId, channelId: ch.id, error: err.message,
      });
    }
  }

  // Fire-and-forget broadcast — never blocks publish. Skipped when the
  // creator unticked the "announce on social feed" toggle.
  if (shouldAnnounce) {
    void broadcastNewVideo({
      videoId,
      channelId: final.channel_id,
      channelSlug: ch.slug || null,
      creatorId: ch.creator_id,
      title: final.title,
      description: final.description || '',
      thumbnailUrl: final.thumbnail_url,
      gifUrl: final.gif_url,
    }).catch((err) => logger.warn('broadcastNewVideo: unexpected error', { videoId, error: err.message }));

    // Auto-announce to @PNPTelevision on X — creator opt-in + free content + rate-limited.
    // Fires only when the creator has enabled announcements in Documentation.
    void announceVideoOnX({
      videoId,
      promoPostId: final.promo_post_id || null,
      creatorId: ch.creator_id,
      creatorUsername: ch.creator_username || null,
      title: final.title,
      thumbnailUrl: final.thumbnail_url,
      gifUrl: final.gif_url,
      accessType: ch.access_type || 'free',
      tags: final.tags || [],
    }).catch((err) => logger.warn('announceVideoOnX: unexpected error', { videoId, error: err.message }));

    // Auto-announce to PNPtv Telegram groups the bot admins.
    // Same consent gate + free-content restriction. No X rate-limit here (small
    // number of groups; Telegram's own per-chat cooldown is enough).
    void announceVideoToTelegramGroups({
      videoId,
      promoPostId: final.promo_post_id || null,
      creatorId: ch.creator_id,
      creatorUsername: ch.creator_username || null,
      title: final.title,
      thumbnailUrl: final.thumbnail_url,
      gifUrl: final.gif_url,
      accessType: ch.access_type || 'free',
    }).catch((err) => logger.warn('announceVideoToTelegramGroups: unexpected error', { videoId, error: err.message }));

  }

  return shapeForApi(final, ch);
}

// ── Delete (soft) ───────────────────────────────────────────────────────────

async function deleteVideo({ videoId, userId, isAdmin }) {
  const v = await loadOwnedVideo(videoId, userId, isAdmin);
  if (v.status === 'removed') return { ok: true, alreadyRemoved: true };

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE channel_videos SET status = 'removed' WHERE id = $1`,
      [videoId]
    );
    if (v.promo_post_id) {
      await client.query(
        `UPDATE social_posts SET is_deleted = true WHERE id = $1`,
        [v.promo_post_id]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { ok: true };
}

// ── List ────────────────────────────────────────────────────────────────────

async function listChannelVideos({ channelId, viewerId, includeDrafts = false }) {
  // Drafts are visible only to the channel owner / collaborators
  const visibilityClause = includeDrafts
    ? `cv.status IN ('published','processing','draft')`
    : `cv.status = 'published'`;
  const r = await query(
    `SELECT cv.id, cv.title, cv.description, cv.tags, cv.duration_sec,
            cv.thumbnail_url, cv.gif_url, cv.status, cv.created_at,
            cv.directus_file_id, cv.mux_playback_id, cv.mux_status,
            cv.uploader_id, cv.view_count, cv.promo_post_id,
            cv.tagged_creator_ids,
            cc.access_type, cc.price_usd, cc.creator_id, cc.slug AS channel_slug
       FROM channel_videos cv
       JOIN creator_channels cc ON cc.id = cv.channel_id
      WHERE cv.channel_id = $1
        AND ${visibilityClause}
      ORDER BY cv.created_at DESC
      LIMIT 100`,
    [channelId]
  );

  if (r.rows.length === 0) return [];

  const accessType = r.rows[0].access_type;
  const channelCreatorId = r.rows[0].creator_id;

  // Callers that own/manage the channel (includeDrafts=true) already went through
  // loadOwnedChannel() and are authorised to see everything.
  // For public viewers we evaluate entitlement once per list call.
  let viewerHasAccess = false;
  if (includeDrafts) {
    // Channel manager — full access.
    viewerHasAccess = true;
  } else if (accessType === 'free') {
    // Free channels: any authenticated user gets the URL; unauthenticated get null.
    viewerHasAccess = !!viewerId;
  } else {
    // Non-free channels (prime / subscription / paid): check entitlements.
    if (!viewerId) {
      viewerHasAccess = false;
    } else if (String(viewerId) === String(channelCreatorId)) {
      // Channel owner always has access.
      viewerHasAccess = true;
    } else {
      try {
        const decision = await EntitlementAccessService.hasResourceAccess(
          String(viewerId), 'channel', String(channelId)
        );
        viewerHasAccess = decision.allowed === true;
      } catch (err) {
        logger.warn('listChannelVideos: entitlement check failed, defaulting to no access', {
          channelId, viewerId, error: err.message,
        });
        viewerHasAccess = false;
      }
    }
  }

  return r.rows.map((row) => ({
    id: row.id,
    title: row.title,
    description: row.description,
    tags: row.tags || [],
    duration_sec: row.duration_sec,
    thumbnail_url: row.thumbnail_url,
    gif_url: row.gif_url,
    video_url: viewerHasAccess
      ? (row.mux_playback_id
          ? muxService.getPlaybackUrl(row.mux_playback_id)
          : directusFileUrl(row.directus_file_id))
      : null,
    // Null out mux_playback_id for non-entitled viewers too — frontends
    // reconstruct the HLS URL directly from this id (muxUsable check in
    // Channels.tsx), bypassing the video_url gate above if it leaks.
    mux_playback_id: viewerHasAccess ? (row.mux_playback_id || null) : null,
    mux_status: row.mux_status || null,
    status: row.status,
    created_at: row.created_at,
    view_count: row.view_count ?? 0,
    promo_post_id: row.promo_post_id ?? null,
    tagged_creator_ids: row.tagged_creator_ids || [],
    channel: {
      slug: row.channel_slug,
      access_type: row.access_type,
      price_usd: row.price_usd ? Number(row.price_usd) : null,
    },
  }));
}

// ── ffmpeg GIF generation ───────────────────────────────────────────────────

/**
 * Generate a 3-second 480p GIF from the source video. Streams input from
 * Directus, writes GIF to a tmp file, uploads it back to Directus, returns
 * the public URL. Resolves on success; rejects on error/timeout.
 */
async function generateGifFromVideo(directusFileId, durationSec = null) {
  const inputUrl = `${directusBaseUrl()}/assets/${directusFileId}?download&access_token=${process.env.DIRECTUS_ADMIN_TOKEN}`;
  const tmpDir = os.tmpdir();
  const tmpName = `cv-gif-${crypto.randomBytes(6).toString('hex')}.gif`;
  const tmpPath = path.join(tmpDir, tmpName);

  let args;
  if (durationSec != null && durationSec >= 15) {
    // 6-frame slideshow GIF sampled evenly across the video's runtime.
    // Skips the first 5% to avoid black leader; one frame every `interval`
    // seconds; 480px wide lanczos; 1.5 s per frame; infinite loop.
    const interval = Math.max(3, Math.floor(durationSec / 7));
    const skipSec = Math.floor(durationSec * 0.05);
    args = [
      '-loglevel', 'error',
      '-y',
      '-ss', String(skipSec),
      '-i', inputUrl,
      '-vf', `fps=1/${interval},scale=480:-1:flags=lanczos`,
      '-frames:v', '6',
      '-delay', '150',
      '-loop', '0',
      tmpPath,
    ];
  } else {
    // Fallback: 3 seconds of 15 fps GIF, 480px wide, lanczos scale, infinite
    // loop. Seek to t=2s to skip black frames / leader. nice -19 keeps the
    // bot's event loop responsive when ffmpeg consumes a CPU.
    args = [
      '-loglevel', 'error',
      '-y',
      '-ss', '2',
      '-i', inputUrl,
      '-t', '3',
      '-vf', 'fps=15,scale=480:-1:flags=lanczos',
      '-loop', '0',
      tmpPath,
    ];
  }

  await new Promise((resolve, reject) => {
    const ff = spawn('nice', ['-n', '19', 'ffmpeg', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    ff.stderr.on('data', (d) => { stderr += String(d); });
    ff.on('error', reject);
    ff.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(0, 200)}`));
    });
  });

  // Re-upload the GIF to Directus
  const buf = await fs.readFile(tmpPath);
  await fs.unlink(tmpPath).catch(() => {});

  const fd = new FormData();
  fd.append('title', `Channel video promo GIF for ${directusFileId}`);
  fd.append('file', buf, { filename: tmpName, contentType: 'image/gif' });
  const { data } = await axios.post(`${directusBaseUrl()}/files`, fd, {
    headers: { ...fd.getHeaders(), ...directusHeaders() },
    maxContentLength: Infinity,
    maxBodyLength: Infinity,
    timeout: 30_000,
  });
  const gifId = data?.data?.id;
  if (!gifId) throw new Error('GIF re-upload returned no id');
  return `https://cms.pnptv.app/assets/${gifId}`;
}

// ── Shape for API ───────────────────────────────────────────────────────────

function shapeForApi(row, channel, extra = {}) {
  // For Bunny-backed rows, always generate a FRESH signed playback URL so the
  // stored URL's expires= timestamp (4h TTL) never leaks past its window. The
  // Bunny library has token auth enabled on BOTH playlist and thumbnail —
  // getThumbnailUrl signs the thumb when BUNNY_STREAM_TOKEN_KEY is set, else
  // falls through to the stored URL.
  let resolvedVideoUrl;
  let resolvedThumbnailUrl = row.thumbnail_url;
  if (row.bunny_guid) {
    try {
      const bunny = require('./bunnyStreamService');
      resolvedVideoUrl = bunny.getPlaybackUrl(row.bunny_guid);
      resolvedThumbnailUrl = bunny.getThumbnailUrl(row.bunny_guid) || row.thumbnail_url;
    } catch { /* fall through to stored URL */ }
  }
  return {
    id: row.id,
    channel_id: row.channel_id,
    title: row.title,
    description: row.description,
    tags: row.tags || [],
    duration_sec: row.duration_sec,
    filesize_bytes: row.filesize_bytes ? Number(row.filesize_bytes) : null,
    thumbnail_url: resolvedThumbnailUrl,
    gif_url: row.gif_url,
    video_url: resolvedVideoUrl
      || (row.mux_playback_id
        ? muxService.getPlaybackUrl(row.mux_playback_id)
        : (row.video_url || directusFileUrl(row.directus_file_id))),
    mux_playback_id: row.mux_playback_id || null,
    mux_status: row.mux_status || null,
    status: row.status,
    promo_post_id: row.promo_post_id ? Number(row.promo_post_id) : null,
    is_featured: row.is_featured ?? false,
    post_to_feed: row.post_to_feed ?? true,
    tagged_creator_ids: row.tagged_creator_ids || [],
    ai_generated_meta: row.ai_generated_meta || {},
    created_at: row.created_at,
    channel: channel
      ? {
          id: channel.id,
          slug: channel.slug,
          name: channel.name,
          access_type: channel.access_type,
          price_usd: channel.price_usd ? Number(channel.price_usd) : null,
        }
      : undefined,
    ...extra,
  };
}

// ── Mux: direct upload URL ────────────────────────────────────────────────────

async function createMuxUpload(userId, channelId, isAdmin = false) {
  const muxService = require('./muxService');
  await loadOwnedChannel(String(channelId), String(userId), isAdmin);
  const { uploadId, uploadUrl } = await muxService.createDirectUpload(
    'https://pnptv.app',
    { watermark: true }
  );
  const { rows: [video] } = await query(
    `INSERT INTO channel_videos
       (uploader_id, channel_id, title, status, mux_upload_id, mux_status)
     VALUES ($1, $2, 'Untitled', 'processing', $3, 'waiting')
     RETURNING id, mux_upload_id`,
    [userId, channelId, uploadId]
  );
  return { videoId: video.id, uploadId, uploadUrl };
}

// ── Mux: single AI call (title + description + tags) ─────────────────────────

async function aiMetadataAll(userId, channelId, videoId, oneLiner) {
  const { rows: [video] } = await query(
    'SELECT id, uploader_id FROM channel_videos WHERE id = $1 AND channel_id = $2',
    [videoId, channelId]
  );
  if (!video) throw Object.assign(new Error('Video not found'), { status: 404 });
  if (String(video.uploader_id) !== String(userId)) throw Object.assign(new Error('Forbidden'), { status: 403 });

  // Fire the three CSAM-safe helpers in parallel. Using them (instead of a
  // hand-rolled adult-persona prompt) avoids xAI's SAFETY_CHECK_TYPE_CSAM 403
  // — see memory: feedback_grok_csam_filter.md.
  const seed = oneLiner.trim();
  const [titleRes, descRes, tagsRes] = await Promise.allSettled([
    grokService.generateSafeVideoTitle({ prompt: seed }),
    grokService.generateImprovedVideoDescription({
      title: '', currentDescription: seed, tags: [],
    }),
    grokService.suggestSafeTags({ prompt: seed, taxonomy: TAG_TAXONOMY }),
  ]);

  const result = {
    title: titleRes.status === 'fulfilled' && titleRes.value
      ? String(titleRes.value).slice(0, 255)
      : seed.slice(0, 80),
    description: descRes.status === 'fulfilled' && descRes.value
      ? String(descRes.value)
      : seed,
    tags: tagsRes.status === 'fulfilled' && Array.isArray(tagsRes.value)
      ? tagsRes.value.slice(0, 8)
      : [],
  };

  const meta = {
    title: titleRes.status === 'fulfilled' ? 'ai' : 'fallback',
    description: descRes.status === 'fulfilled' ? 'ai' : 'fallback',
    tags: tagsRes.status === 'fulfilled' ? 'ai' : 'fallback',
  };
  if (titleRes.status === 'rejected') logger.warn('aiMetadataAll: safe title failed', { err: titleRes.reason?.message });
  if (descRes.status === 'rejected') logger.warn('aiMetadataAll: safe description failed', { err: descRes.reason?.message });
  if (tagsRes.status === 'rejected') logger.warn('aiMetadataAll: safe tags failed', { err: tagsRes.reason?.message });

  await query(
    `UPDATE channel_videos SET title = $1, description = $2, tags = $3,
       ai_generated_meta = $4 WHERE id = $5`,
    [result.title, result.description, result.tags,
     JSON.stringify(meta), videoId]
  );
  return result;
}

// ── Mux: thumbnail options ────────────────────────────────────────────────────

async function getMuxThumbnails(userId, channelId, videoId, isAdmin = false) {
  const muxService = require('./muxService');
  const { rows: [video] } = await query(
    'SELECT mux_playback_id, uploader_id FROM channel_videos WHERE id = $1 AND channel_id = $2',
    [videoId, channelId]
  );
  if (!video) throw Object.assign(new Error('Video not found'), { status: 404 });
  if (!isAdmin && String(video.uploader_id) !== String(userId)) throw Object.assign(new Error('Forbidden'), { status: 403 });
  if (!video.mux_playback_id) return [];
  return muxService.getThumbnailOptions(video.mux_playback_id);
}

// ── Mux: webhook handler ──────────────────────────────────────────────────────

async function handleMuxWebhook(event) {
  const muxService = require('./muxService');
  const { type, data } = event;

  if (type === 'video.upload.asset_created') {
    const { id: assetId, upload_id: uploadId } = data;
    await query(
      `UPDATE channel_videos SET mux_asset_id = $1, mux_status = 'preparing'
       WHERE mux_upload_id = $2`,
      [assetId, uploadId]
    );
    logger.info('mux webhook: upload linked to asset', { uploadId, assetId });
  }

  if (type === 'video.asset.ready') {
    const { id: assetId, playback_ids, duration } = data;
    const playbackId = playback_ids?.[0]?.id;
    if (!playbackId) { logger.warn('mux webhook: asset.ready missing playback_id', { assetId }); return; }
    const durationSec = duration ? Math.round(duration) : null;
    const thumbUrl = muxService.getThumbnailUrl(playbackId, { percentage: 25 });
    await query(
      `UPDATE channel_videos
       SET mux_playback_id = $1, mux_status = 'ready',
           status = CASE WHEN status = 'processing' THEN 'draft' ELSE status END,
           duration_sec = COALESCE($2, duration_sec),
           thumbnail_url = COALESCE(thumbnail_url, $3)
       WHERE mux_asset_id = $4`,
      [playbackId, durationSec, thumbUrl, assetId]
    );
    logger.info('mux webhook: asset ready', { assetId, playbackId });
  }

  if (type === 'video.asset.errored') {
    await query(
      `UPDATE channel_videos SET mux_status = 'errored', status = 'failed' WHERE mux_asset_id = $1`,
      [data.id]
    );
    logger.warn('mux webhook: asset errored', { assetId: data.id });
  }

  if (type === 'video.upload.cancelled') {
    const uploadId = data.id;
    await query(
      `UPDATE channel_videos SET mux_status = 'cancelled', status = 'failed' WHERE mux_upload_id = $1`,
      [uploadId]
    );
    logger.warn('mux webhook: upload cancelled', { uploadId });
  }

  if (type === 'video.upload.errored') {
    const uploadId = data.id;
    await query(
      `UPDATE channel_videos SET mux_status = 'errored', status = 'failed' WHERE mux_upload_id = $1`,
      [uploadId]
    );
    logger.warn('mux webhook: upload errored', { uploadId, error: data.error?.message });
  }
}

// ── Maintenance ──────────────────────────────────────────────────────────────

async function failStuckVideoUploads() {
  const result = await query(
    `UPDATE channel_videos
     SET status = 'failed', updated_at = NOW()
     WHERE status = 'processing'
       AND created_at < NOW() - INTERVAL '1 hour'
     RETURNING id`
  );
  const count = result.rowCount || 0;
  if (count > 0) {
    logger.warn('channel_videos: flipped stuck processing rows to failed', { count, ids: result.rows.map(r => r.id) });
  }
  return count;
}

// ── Backfill: creator promo posts for existing published videos ───────────────
// Idempotent — only processes videos where creator_promo_post_id IS NULL.
// Call via POST /api/admin/backfill-creator-promo-posts { limit, dryRun }.
async function backfillCreatorPromoPosts({ limit = 10, dryRun = false } = {}) {
  const rows = (await query(
    `SELECT cv.id, cv.title, cv.description, cv.directus_file_id, cv.duration_sec,
            cv.gif_url, cv.thumbnail_url, cv.mux_playback_id, cv.channel_id,
            cc.creator_id, cc.name AS channel_name, cc.slug AS channel_slug,
            cc.access_type, u.username AS creator_username
       FROM channel_videos cv
       JOIN creator_channels cc ON cv.channel_id = cc.id
       JOIN users u ON u.id = cc.creator_id
      WHERE cv.status = 'published'
        AND cv.creator_promo_post_id IS NULL
      ORDER BY cv.created_at ASC
      LIMIT $1`,
    [limit]
  )).rows;

  const results = [];
  for (const v of rows) {
    if (dryRun) {
      results.push({ videoId: v.id, creatorUsername: v.creator_username, status: 'dry_run' });
      continue;
    }
    try {
      let gifUrl = v.gif_url;
      if (!gifUrl && v.directus_file_id) {
        try {
          gifUrl = await generateGifFromVideo(v.directus_file_id, v.duration_sec);
          await query(`UPDATE channel_videos SET gif_url = $2 WHERE id = $1`, [v.id, gifUrl]);
        } catch (gifErr) {
          logger.warn('backfill: gif generation failed', { videoId: v.id, error: gifErr.message });
        }
      }
      if (!gifUrl) {
        results.push({ videoId: v.id, status: 'skipped_no_gif' });
        continue;
      }

      const directusBase = (process.env.DIRECTUS_PUBLIC_URL || 'https://cms.pnptv.app').replace(/\/$/, '');
      const rawDesc = (v.description || '').trim();
      const creatorContent = [
        `🎬 ${v.title}`,
        rawDesc ? rawDesc.slice(0, 120) + (rawDesc.length > 120 ? '…' : '') : null,
        `🔒 Exclusivo para suscriptores`,
      ].filter(Boolean).join('\n\n').slice(0, 800);

      const creatorMetadata = {
        kind: 'channel_promo',
        channel_id: v.channel_id,
        channel_slug: v.channel_slug ?? '',
        channel_name: v.channel_name ?? '',
        creator_id: v.creator_id ?? '',
        creator_username: v.creator_username ?? null,
        access_type: v.access_type ?? 'subscription',
        price_usd: null,
        video_id: v.id,
        video_directus_id: v.directus_file_id ?? '',
        video_url: v.mux_playback_id
          ? muxService.getPlaybackUrl(v.mux_playback_id)
          : (v.directus_file_id ? `${directusBase}/assets/${v.directus_file_id}` : ''),
        has_animated_gif: true,
        is_creator_post: true,
      };

      const insert = await query(
        `INSERT INTO social_posts
           (user_id, content, media_url, media_type, metadata, is_exclusive,
            content_tier, channel_id, video_title, video_description, video_thumbnail_url, created_at)
         VALUES ($1, $2, $3, 'gif', $4, false, 'free', $5, $6, $7, $8, NOW())
         RETURNING id`,
        [
          String(v.creator_id), creatorContent, gifUrl, JSON.stringify(creatorMetadata),
          v.channel_id,
          (v.title || '').toString().slice(0, 200) || null,
          (v.description || '').toString().slice(0, 2000) || null,
          v.thumbnail_url || null,
        ]
      );
      const newPostId = insert.rows[0]?.id;
      if (newPostId) {
        await query(`UPDATE channel_videos SET creator_promo_post_id = $2 WHERE id = $1`, [v.id, newPostId]);
        results.push({ videoId: v.id, creatorUsername: v.creator_username, newPostId, status: 'created' });
      }
    } catch (err) {
      results.push({ videoId: v.id, status: 'error', error: err.message });
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return results;
}

module.exports = {
  loadOwnedChannel,
  getStorageQuota,
  assertStorageCapacity,
  uploadVideo,
  aiTitle,
  aiDescription,
  aiTags,
  updateVideo,
  publishVideo,
  deleteVideo,
  listChannelVideos,
  failStuckVideoUploads,
  TAG_TAXONOMY,
  createMuxUpload,
  aiMetadataAll,
  getMuxThumbnails,
  handleMuxWebhook,
  backfillCreatorPromoPosts,
  shapeForApi,
};
