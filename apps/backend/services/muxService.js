'use strict';

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const logger = require('../utils/logger');

// Feature flag: when true, direct uploads are created with playback_policy 'signed'
// and all URL builders in this module append a short-lived JWT (?token=...).
// Public-policy playback IDs created before the flag was enabled continue to
// work — Mux ignores the token param on public playbacks. Signed-policy IDs
// without a valid token return 403.
//
// Required env when flag is on:
//   MUX_SIGNING_KEY_ID       — public key id (from Mux dashboard)
//   MUX_SIGNING_KEY_PRIVATE  — base64-encoded PEM of the matching private key
// Optional:
//   MUX_SIGNED_URL_TTL_SEC   — default 3600 (1 h)
function isSignedMode() {
  if (process.env.MUX_SIGNED_PLAYBACK !== 'true') return false;
  return Boolean(process.env.MUX_SIGNING_KEY_ID && process.env.MUX_SIGNING_KEY_PRIVATE);
}

let _privateKey = null;
function getPrivateKey() {
  if (_privateKey) return _privateKey;
  const b64 = process.env.MUX_SIGNING_KEY_PRIVATE;
  if (!b64) return null;
  try {
    _privateKey = Buffer.from(b64, 'base64').toString('utf8');
    return _privateKey;
  } catch (err) {
    logger.error('muxService: failed to decode MUX_SIGNING_KEY_PRIVATE', { err: err.message });
    return null;
  }
}

function defaultTtlSec() {
  const raw = Number(process.env.MUX_SIGNED_URL_TTL_SEC);
  return Number.isFinite(raw) && raw > 0 ? raw : 3600;
}

// Mux audience codes: 'v' = video playback, 't' = thumbnail, 'g' = animated gif,
// 's' = storyboard. See https://docs.mux.com/guides/secure-video-playback
function signToken(playbackId, audience, ttlSec) {
  const kid = process.env.MUX_SIGNING_KEY_ID;
  const key = getPrivateKey();
  if (!kid || !key) return null;
  try {
    return jwt.sign(
      { sub: playbackId, aud: audience },
      key,
      {
        algorithm: 'RS256',
        keyid: kid,
        expiresIn: Math.max(60, ttlSec || defaultTtlSec()),
      }
    );
  } catch (err) {
    logger.error('muxService: JWT sign failed', { playbackId, audience, err: err.message });
    return null;
  }
}

let _mux = null;
function getMux() {
  if (_mux) return _mux;
  const Mux = require('@mux/mux-node');
  _mux = new Mux({
    tokenId: process.env.MUX_TOKEN_ID,
    tokenSecret: process.env.MUX_TOKEN_SECRET,
  });
  return _mux;
}

async function createDirectUpload(corsOrigin = 'https://pnptv.app', opts = {}) {
  const mux = getMux();
  const settings = {
    playback_policy: isSignedMode() ? ['signed'] : ['public'],
    encoding_tier: 'smart',
  };

  // Baked-in PNPtv watermark (channel uploads opt in via opts.watermark).
  // Mux fetches the overlay URL once at transcode time and burns it into
  // every rendition — survives download, screen-recording, direct HLS pull.
  if (opts.watermark) {
    settings.input = [
      {
        // Dedicated transparent-background watermark (logo-final.png has baked-in
        // black fill — looked like a black tile over the video).
        url: 'https://pnptv.app/logo-watermark.png',
        overlay_settings: {
          vertical_align: 'bottom',
          vertical_margin: '4%',
          horizontal_align: 'right',
          horizontal_margin: '4%',
          width: '8%',
          opacity: '35%',
        },
      },
    ];
  }

  const upload = await mux.video.uploads.create({
    cors_origin: corsOrigin,
    new_asset_settings: settings,
  });
  return { uploadId: upload.id, uploadUrl: upload.url };
}

async function getAsset(assetId) {
  return getMux().video.assets.retrieve(assetId);
}

async function getUpload(uploadId) {
  return getMux().video.uploads.retrieve(uploadId);
}

function getPlaybackUrl(playbackId, { ttlSec } = {}) {
  if (!playbackId) return null;
  const base = `https://stream.mux.com/${playbackId}.m3u8`;
  if (!isSignedMode()) return base;
  const token = signToken(playbackId, 'v', ttlSec);
  return token ? `${base}?token=${token}` : base;
}

function getThumbnailUrl(playbackId, opts = {}) {
  if (!playbackId) return null;
  const {
    time,
    percentage = 25,
    width = 320,
    fitMode = 'preserve',
    ttlSec,
  } = opts;
  // fit_mode=preserve keeps the video's natural aspect ratio so portrait videos
  // don't get cropped to a 16:9 landscape thumbnail (smartcrop default).
  const params = new URLSearchParams({ width: String(width), fit_mode: fitMode });
  if (time != null) params.set('time', String(time));
  else params.set('percentage', String(percentage));
  if (isSignedMode()) {
    const token = signToken(playbackId, 't', ttlSec);
    if (token) params.set('token', token);
  }
  return `https://image.mux.com/${playbackId}/thumbnail.jpg?${params.toString()}`;
}

function getThumbnailOptions(playbackId) {
  if (!playbackId) return [];
  return [
    { label: 'Inicio', url: getThumbnailUrl(playbackId, { percentage: 10, fitMode: 'smartcrop' }) },
    { label: 'Medio',  url: getThumbnailUrl(playbackId, { percentage: 50, fitMode: 'smartcrop' }) },
    { label: 'Final',  url: getThumbnailUrl(playbackId, { percentage: 90, fitMode: 'smartcrop' }) },
  ];
}

async function deleteAsset(assetId) {
  try {
    await getMux().video.assets.delete(assetId);
  } catch (err) {
    logger.warn('muxService.deleteAsset failed', { assetId, err: err.message });
  }
}

function verifyWebhookSignature(rawBody, signature, secret) {
  try {
    const parts = Object.fromEntries(
      signature.split(',').map(p => { const i = p.indexOf('='); return [p.slice(0, i), p.slice(i + 1)]; })
    );
    const timestamp = parts.t;
    const expectedHash = parts.v1;
    if (!timestamp || !expectedHash) return false;
    if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
    const payload = `${timestamp}.${rawBody}`;
    const computed = crypto.createHmac('sha256', secret).update(payload).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(computed, 'hex'), Buffer.from(expectedHash, 'hex'));
  } catch {
    return false;
  }
}

module.exports = {
  createDirectUpload,
  getAsset,
  getUpload,
  getPlaybackUrl,
  getThumbnailUrl,
  getThumbnailOptions,
  deleteAsset,
  verifyWebhookSignature,
  isSignedMode,
};
