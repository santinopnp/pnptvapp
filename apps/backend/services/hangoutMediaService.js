'use strict';

/**
 * hangoutMediaService.js
 *
 * Processes media uploads for hangout group chats, storing files in
 * per-hangout subdirectories: /public/uploads/hangouts/<hangoutId>/
 *
 * Image processing:
 *   - Resize to max 1920px on longest edge (preserving aspect ratio)
 *   - Convert to WebP at quality 80
 *   - Generate 400px thumbnail
 *
 * Video processing:
 *   - Store as-is (mp4/webm)
 *   - Extract poster frame at 1 second via ffmpeg
 *   - Probe duration/dimensions via ffprobe when available
 *
 * This service delegates common validation to chatMediaService's
 * resolveMediaType helper, then does its own storage with hangout-specific
 * directory layout.
 */

const path = require('path');
const fs = require('fs').promises;
const { execFile } = require('child_process');
const { promisify } = require('util');
const sharp = require('sharp');
const FileType = require('../bot/utils/fileType');
const logger = require('../utils/logger');
const { resolveMediaType } = require('./chatMediaService');

const execFileAsync = promisify(execFile);

// ── Configuration ────────────────────────────────────────────────────────────

const IMAGE_MAX_DIMENSION = 1920;
const IMAGE_THUMB_DIMENSION = 400;
const IMAGE_QUALITY = 80;
const THUMB_QUALITY = 72;

// Max file sizes enforced at the multer level, but we double-check here
const IMAGE_MAX_BYTES = 20 * 1024 * 1024;   // 20 MB
const VIDEO_MAX_BYTES = 200 * 1024 * 1024;  // 200 MB
const AUDIO_MAX_BYTES = 100 * 1024 * 1024;  // 100 MB

// Base uploads directory relative to monorepo root
// __dirname = /app/apps/backend/services  =>  ../../../public
const UPLOAD_ROOT = path.join(__dirname, '../../../public/uploads/hangouts');

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Ensure the per-hangout upload directory exists.
 */
async function ensureDir(hangoutId) {
  const dir = path.join(UPLOAD_ROOT, String(hangoutId));
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Build a public URL path for a file inside the hangout upload directory.
 */
function publicUrl(hangoutId, filename) {
  return `/uploads/hangouts/${hangoutId}/${filename}`;
}

// ── Image processing ─────────────────────────────────────────────────────────

async function processImage(buffer, hangoutId, userId) {
  const dir = await ensureDir(hangoutId);
  const ts = Date.now();

  // GIF bypass: save as-is to preserve animation; thumbnail from first frame
  const initialMeta = await sharp(buffer, { failOn: 'none' }).metadata();
  if (initialMeta.format === 'gif') {
    const gifFilename = `img-${userId}-${ts}.gif`;
    const thumbFilename = `img-${userId}-${ts}-thumb.webp`;
    await fs.writeFile(path.join(dir, gifFilename), buffer);
    await sharp(buffer, { failOn: 'none' })
      .resize(IMAGE_THUMB_DIMENSION, IMAGE_THUMB_DIMENSION, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: THUMB_QUALITY })
      .toFile(path.join(dir, thumbFilename));
    return {
      mediaUrl: publicUrl(hangoutId, gifFilename),
      thumbUrl: publicUrl(hangoutId, thumbFilename),
      width: initialMeta.width || null,
      height: initialMeta.height || null,
      metadata: {
        originalWidth: initialMeta.width || null,
        originalHeight: initialMeta.height || null,
        format: 'gif',
      },
    };
  }

  const mainFilename = `img-${userId}-${ts}.webp`;
  const thumbFilename = `img-${userId}-${ts}-thumb.webp`;
  const mainPath = path.join(dir, mainFilename);
  const thumbPath = path.join(dir, thumbFilename);

  const sharpOpts = { failOn: 'none' };
  const meta = await sharp(buffer, sharpOpts).metadata();

  const mainInfo = await sharp(buffer, sharpOpts)
    .rotate()
    .withMetadata(false)
    .resize(IMAGE_MAX_DIMENSION, IMAGE_MAX_DIMENSION, {
      fit: 'inside',
      withoutEnlargement: true,
    })
    .webp({ quality: IMAGE_QUALITY })
    .toFile(mainPath);

  await sharp(buffer, sharpOpts)
    .rotate()
    .withMetadata(false)
    .resize(IMAGE_THUMB_DIMENSION, IMAGE_THUMB_DIMENSION, {
      fit: 'inside',
      withoutEnlargement: true,
    })
    .webp({ quality: THUMB_QUALITY })
    .toFile(thumbPath);

  return {
    mediaUrl: publicUrl(hangoutId, mainFilename),
    thumbUrl: publicUrl(hangoutId, thumbFilename),
    width: mainInfo.width || meta.width || null,
    height: mainInfo.height || meta.height || null,
    metadata: {
      originalWidth: meta.width || null,
      originalHeight: meta.height || null,
      format: meta.format || null,
    },
  };
}

// ── Video processing ─────────────────────────────────────────────────────────

// Webm (MediaRecorder output) and QuickTime don't play everywhere — iOS
// Safari in particular fails on VP8/VP9 webm. Short clips such as video notes
// are transcoded in the background to H.264/AAC MP4 (+faststart) so they
// start instantly on every device. Big uploads are left as-is to keep CPU sane.
const TRANSCODE_MAX_BYTES = parseInt(process.env.HANGOUT_TRANSCODE_MAX_BYTES || String(60 * 1024 * 1024), 10);

async function extractPoster(videoPath, thumbPath) {
  // -ss 1 fails on clips shorter than a second (common for quick video notes),
  // so fall back to the very first frame.
  for (const seek of ['00:00:01', '00:00:00']) {
    try {
      await execFileAsync('ffmpeg', [
        '-y', '-ss', seek, '-i', videoPath,
        '-frames:v', '1', '-vf', 'scale=400:-2', '-q:v', '2', thumbPath,
      ], { timeout: 30000 });
      const st = await fs.stat(thumbPath).catch(() => null);
      if (st && st.size > 0) return true;
    } catch (_) { /* try next seek */ }
  }
  await fs.unlink(thumbPath).catch(() => {});
  return false;
}

async function transcodeToMp4(srcPath, dstPath, { square = false } = {}) {
  const vf = square
    // Centre-crop to a square and cap at 480px — exactly what a round video note shows.
    ? "crop='min(iw,ih)':'min(iw,ih)',scale='min(480,iw)':-2"
    : "scale='min(1280,iw)':-2";
  await execFileAsync('ffmpeg', [
    '-y', '-i', srcPath,
    '-vf', vf,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p', '-profile:v', 'main',
    '-c:a', 'aac', '-b:a', '96k', '-ac', '1',
    '-movflags', '+faststart',
    dstPath,
  ], { timeout: 120000 });
  const st = await fs.stat(dstPath);
  if (!st || st.size === 0) throw new Error('empty transcode output');
  return st.size;
}

async function processVideo(buffer, hangoutId, userId, mimetype, options = {}) {
  const dir = await ensureDir(hangoutId);
  const ts = Date.now();
  // mimetype may still carry codec params ("video/webm;codecs=vp9,opus") —
  // compare the base type, otherwise webm blobs were saved with a .mp4 name
  // and served as video/mp4, which breaks playback outside Chrome.
  const baseMime = String(mimetype || '').toLowerCase().split(';')[0].trim();
  const ext = baseMime === 'video/webm' ? 'webm' : baseMime === 'video/quicktime' ? 'mov' : 'mp4';
  const base = `vid-${userId}-${ts}`;
  const videoFilename = `${base}.${ext}`;
  const thumbFilename = `${base}-thumb.webp`;
  const videoPath = path.join(dir, videoFilename);
  const thumbPath = path.join(dir, thumbFilename);

  // Write to disk first — must complete before we can return the URL
  await fs.writeFile(videoPath, buffer);

  const isVideoNote = options.messageType === 'video_note';
  const shouldTranscode = ext !== 'mp4' && buffer.length <= TRANSCODE_MAX_BYTES;

  // ffmpeg (thumbnail/transcode) + ffprobe (metadata) run in the background so
  // the HTTP response is not held up. The controller awaits this promise after
  // sending the 201, then patches the DB row and emits hangout:media:ready.
  const backgroundTask = (async () => {
    let playablePath = videoPath;
    let transcoded = null;
    if (shouldTranscode) {
      const mp4Filename = `${base}.mp4`;
      const mp4Path = path.join(dir, mp4Filename);
      try {
        const size = await transcodeToMp4(videoPath, mp4Path, { square: isVideoNote });
        playablePath = mp4Path;
        transcoded = { mediaUrl: publicUrl(hangoutId, mp4Filename), mediaMime: 'video/mp4', fileSize: size, originalPath: videoPath };
      } catch (err) {
        logger.warn('hangoutMediaService: mp4 transcode failed — keeping original', { file: videoFilename, error: err.message });
        await fs.unlink(mp4Path).catch(() => {});
      }
    }

    const thumbUrl = (await extractPoster(playablePath, thumbPath)) ? publicUrl(hangoutId, thumbFilename) : null;
    if (!thumbUrl) logger.warn('hangoutMediaService: ffmpeg thumbnail failed', { file: videoFilename });

    let probeData = { fileSize: transcoded?.fileSize || buffer.length };
    try {
      const { stdout } = await execFileAsync('ffprobe', [
        '-v', 'quiet', '-print_format', 'json', '-show_streams', '-show_format', playablePath,
      ], { timeout: 15000 });
      const info = JSON.parse(stdout);
      const videoStream = (info.streams || []).find(s => s.codec_type === 'video');
      const dur = info.format?.duration ? parseFloat(info.format.duration) : NaN;
      probeData = {
        duration: Number.isFinite(dur) ? dur : null,
        width: videoStream?.width || null,
        height: videoStream?.height || null,
        codec: videoStream?.codec_name || null,
        fileSize: info.format?.size ? parseInt(info.format.size, 10) : probeData.fileSize,
      };
    } catch (probeErr) {
      logger.warn('hangoutMediaService: ffprobe failed', { error: probeErr.message });
    }
    return { thumbUrl, probeData, transcoded };
  })();

  return {
    mediaUrl: publicUrl(hangoutId, videoFilename),
    thumbUrl: null,
    width: null,
    height: null,
    metadata: { fileSize: buffer.length },
    backgroundTask,
  };
}

// ── Audio processing (voice notes — saved as-is, no transcoding) ────────────

async function processAudio(buffer, hangoutId, userId, mimetype) {
  const dir = await ensureDir(hangoutId);
  const ts = Date.now();
  const ext = mimetype.includes('ogg') ? 'ogg' : mimetype.includes('mp4') || mimetype.includes('m4a') ? 'm4a' : 'webm';
  const filename = `voice-${userId}-${ts}.${ext}`;
  const filePath = path.join(dir, filename);

  await fs.writeFile(filePath, buffer);

  return {
    mediaUrl: publicUrl(hangoutId, filename),
    thumbUrl: null,
    width: null,
    height: null,
    metadata: { duration: null },
  };
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Process a hangout media upload.
 *
 * @param {object}       file       Multer file object (memoryStorage)
 * @param {number|string} hangoutId Hangout group ID (for directory partitioning)
 * @param {number|string} userId    Authenticated user ID (for filename uniqueness)
 * @returns {Promise<{
 *   mediaType: 'image'|'video',
 *   mediaMime: string,
 *   mediaUrl: string,
 *   thumbUrl: string|null,
 *   width: number|null,
 *   height: number|null,
 *   metadata: object,
 * }>}
 * @throws {Error} with .userMessage and .statusCode on validation failure
 */
async function processHangoutMedia(file, hangoutId, userId, options = {}) {
  if (!file || !file.buffer || !file.mimetype) {
    const err = new Error('No file uploaded');
    err.userMessage = 'No file was received. Please try again.';
    err.statusCode = 400;
    throw err;
  }

  const detected = await FileType.fromBuffer(file.buffer);
  const MAGIC_ALLOWED = new Set([
    'image/jpeg', 'image/png', 'image/webp', 'image/gif',
    'video/mp4', 'video/webm', 'video/quicktime', 'video/x-m4v',
    'audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg',
  ]);
  if (!detected || !MAGIC_ALLOWED.has(detected.mime)) {
    const err = new Error(`Rejected file: detected ${detected?.mime || 'unknown'} type`);
    err.statusCode = 400;
    throw err;
  }

  // Normalize MIME: strip codec parameters (e.g. "video/webm;codecs=vp9,opus" → "video/webm")
  // so that MediaRecorder blobs pass resolveMediaType without needing exact codec string matches.
  const normalizedMime = (file.mimetype || '').toLowerCase().split(';')[0].trim();
  const mediaType = resolveMediaType(normalizedMime);
  if (!mediaType) {
    const err = new Error(`Disallowed mime type: ${file.mimetype}`);
    err.userMessage = 'Only images, videos, and voice messages are allowed.';
    err.statusCode = 400;
    throw err;
  }

  // Enforce size limits per media type
  if (mediaType === 'image' && file.buffer.length > IMAGE_MAX_BYTES) {
    const err = new Error('Image exceeds 20 MB limit');
    err.userMessage = 'Images must be under 20 MB.';
    err.statusCode = 400;
    throw err;
  }
  if (mediaType === 'video' && file.buffer.length > VIDEO_MAX_BYTES) {
    const err = new Error('Video exceeds 200 MB limit');
    err.userMessage = 'Videos must be under 200 MB.';
    err.statusCode = 400;
    throw err;
  }
  if (mediaType === 'audio' && file.buffer.length > AUDIO_MAX_BYTES) {
    const err = new Error('Audio exceeds 100 MB limit');
    err.userMessage = 'Voice messages must be under 100 MB.';
    err.statusCode = 400;
    throw err;
  }

  try {
    if (mediaType === 'image') {
      const result = await processImage(file.buffer, hangoutId, userId);
      return {
        mediaType: 'image',
        mediaMime: file.mimetype.toLowerCase(),
        mediaUrl: result.mediaUrl,
        thumbUrl: result.thumbUrl,
        width: result.width,
        height: result.height,
        metadata: result.metadata,
      };
    }

    if (mediaType === 'audio') {
      const result = await processAudio(file.buffer, hangoutId, userId, file.mimetype.toLowerCase());
      return {
        mediaType: 'audio',
        mediaMime: file.mimetype.toLowerCase(),
        mediaUrl: result.mediaUrl,
        thumbUrl: null,
        width: null,
        height: null,
        metadata: result.metadata,
      };
    }

    // Prefer the magic-byte type: some browsers label webm recordings as
    // video/mp4 (or octet-stream), which used to pick the wrong extension.
    const videoMime = detected.mime.startsWith('video/') ? detected.mime : file.mimetype.toLowerCase();
    const result = await processVideo(file.buffer, hangoutId, userId, videoMime, options);
    return {
      mediaType: 'video',
      mediaMime: file.mimetype.toLowerCase(),
      mediaUrl: result.mediaUrl,
      thumbUrl: result.thumbUrl,
      width: result.width,
      height: result.height,
      metadata: result.metadata,
      backgroundTask: result.backgroundTask,
    };
  } catch (processingErr) {
    if (processingErr.userMessage) throw processingErr;
    logger.error('hangoutMediaService: processing error', processingErr);
    const err = new Error('Media processing failed');
    err.userMessage = 'Could not process the uploaded file. Please try a different file.';
    err.statusCode = 500;
    throw err;
  }
}

module.exports = {
  processHangoutMedia,
  IMAGE_MAX_BYTES,
  VIDEO_MAX_BYTES,
};
