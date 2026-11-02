const fs = require('fs');
const fsp = require('fs').promises;
const path = require('path');
const logger = require('../utils/logger');
const { query } = require('../config/postgres');

const UPLOADS_BASE = path.resolve(__dirname, '../../../public/uploads');
const PUBLIC_BASE = path.resolve(__dirname, '../../../public');

// Resolve a stored URL path like "/uploads/posts/foo.webp" to an absolute
// filesystem path, refusing anything that escapes PUBLIC_BASE. Returns null
// when the URL doesn't belong to our uploads tree (e.g. external CDN, S3).
function _resolveUploadPath(urlPath) {
  if (!urlPath || typeof urlPath !== 'string') return null;
  if (!urlPath.startsWith('/uploads/')) return null;
  const abs = path.resolve(PUBLIC_BASE, urlPath.replace(/^\//, ''));
  if (!abs.startsWith(UPLOADS_BASE + path.sep)) return null;
  return abs;
}

async function _unlinkIfExists(absPath) {
  if (!absPath) return false;
  try {
    await fsp.unlink(absPath);
    return true;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.warn('[MediaCleanup] unlink failed', { path: absPath, error: err.message });
    }
    return false;
  }
}

/**
 * Delete the on-disk media for a social post (image/video + thumbnail).
 * Called from SocialPostService.deletePost after the row is soft-deleted.
 * Idempotent, non-fatal: a filesystem miss never blocks the delete flow.
 */
async function deletePostMedia(postId) {
  if (!postId) return { deleted: 0 };
  let row;
  try {
    const { rows } = await query(
      'SELECT media_url, video_thumbnail_url FROM social_posts WHERE id = $1 LIMIT 1',
      [postId]
    );
    row = rows[0];
  } catch (err) {
    logger.warn('[MediaCleanup] deletePostMedia: lookup failed', { postId, error: err.message });
    return { deleted: 0 };
  }
  if (!row) return { deleted: 0 };

  const candidates = [row.media_url, row.video_thumbnail_url]
    .map(_resolveUploadPath)
    .filter(Boolean);

  let deleted = 0;
  for (const abs of candidates) {
    if (await _unlinkIfExists(abs)) deleted++;
  }
  if (deleted > 0) {
    logger.info('[MediaCleanup] deletePostMedia', { postId, deleted, candidates: candidates.length });
  }
  return { deleted };
}

async function cleanupOldAvatars() {
  // Not yet implemented
}

async function cleanupOldPostMedia(days) {
  // Not yet implemented
}

async function cleanupOldDmMedia(days = 7) {
  const chatDir = path.join(UPLOADS_BASE, 'chat');
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  let deleted = 0;
  let freed = 0;

  if (!fs.existsSync(chatDir)) return { deleted, freed };

  let files;
  try {
    files = fs.readdirSync(chatDir);
  } catch (err) {
    logger.warn('[MediaCleanup] Cannot read chat dir', { error: err.message });
    return { deleted, freed };
  }

  for (const file of files) {
    const filePath = path.join(chatDir, file);
    try {
      const s = fs.statSync(filePath);
      if (s.isFile() && s.mtimeMs < cutoff) {
        freed += s.size;
        fs.unlinkSync(filePath);
        deleted++;
      }
    } catch (err) {
      logger.warn('[MediaCleanup] Skipping file', { file, error: err.message });
    }
  }

  logger.info('[MediaCleanup] DM media cleanup done', {
    deleted,
    freedMB: (freed / 1024 / 1024).toFixed(1),
    days,
  });

  return { deleted, freed };
}

module.exports = { deletePostMedia, cleanupOldAvatars, cleanupOldPostMedia, cleanupOldDmMedia };
