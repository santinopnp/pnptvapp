'use strict';
/**
 * bunnyStreamService — Bunny Stream para los shows pregrabados de creadores
 * Crystal.
 *
 * Por qué subida directa navegador → Bunny (TUS) y no vía backend:
 * cada slot son hasta 2 h de vídeo (~2 GB). Pasarlo por el servidor lo
 * escribiría en un disco que ya está al 86%, y una subida rota a mitad dejaría
 * basura. TUS además es reanudable, que a 2 GB por móvil no es opcional.
 *
 * El backend solo:
 *   1. crea el objeto de vídeo en Bunny (necesita la API key, que NUNCA sale
 *      al cliente), y
 *   2. firma la subida TUS con una expiración corta.
 * El navegador sube los bytes directamente a Bunny con esa firma.
 *
 * Env:
 *   BUNNY_STREAM_LIBRARY_ID     id numérico de la librería
 *   BUNNY_STREAM_API_KEY        clave DE LA LIBRERÍA (no la de cuenta)
 *   BUNNY_STREAM_CDN_HOSTNAME   vz-xxxxxxxx.b-cdn.net
 *   BUNNY_STREAM_TOKEN_KEY      opcional: token auth de la librería. Si está,
 *                               las URLs de reproducción se firman y caducan.
 */
const crypto = require('crypto');
const logger = require('../utils/logger');

const API_BASE = 'https://video.bunnycdn.com';
const TUS_ENDPOINT = 'https://video.bunnycdn.com/tusupload';

const LIBRARY_ID    = process.env.BUNNY_STREAM_LIBRARY_ID     || '';
const API_KEY       = process.env.BUNNY_STREAM_API_KEY         || '';
const CDN_HOST      = process.env.BUNNY_STREAM_CDN_HOSTNAME    || '';
const TOKEN_KEY     = process.env.BUNNY_STREAM_TOKEN_KEY       || '';
const COLLECTION_ID = process.env.BUNNY_STREAM_COLLECTION_ID   || '';

// Legacy library 810604 — still has token auth enabled; old videos remain there.
// New uploads go to LIBRARY_ID (814031). Dispatch by bunny_library_id from DB.
const LEGACY_LIBRARY_ID = '810604';
const LEGACY_CDN_HOST   = process.env.BUNNY_STREAM_LEGACY_CDN_HOSTNAME || '';
const LEGACY_TOKEN_KEY  = process.env.BUNNY_STREAM_LEGACY_TOKEN_KEY    || '';

function _cdnConfig(libraryId) {
  if (String(libraryId) === LEGACY_LIBRARY_ID && LEGACY_CDN_HOST) {
    return { cdnHost: LEGACY_CDN_HOST, tokenKey: LEGACY_TOKEN_KEY };
  }
  return { cdnHost: CDN_HOST, tokenKey: TOKEN_KEY };
}

/** Subida TUS: 6 h de margen. Un slot de 2 h por conexión lenta puede tardar. */
const TUS_EXPIRY_SECONDS = 6 * 60 * 60;
/** Reproducción firmada: 4 h, suficiente para ver un loop de 2 h entero. */
const PLAYBACK_EXPIRY_SECONDS = 4 * 60 * 60;

function isConfigured() {
  return Boolean(LIBRARY_ID && API_KEY && CDN_HOST);
}

function _assertConfigured() {
  if (!isConfigured()) {
    const err = new Error('Bunny Stream no está configurado');
    err.code = 'BUNNY_NOT_CONFIGURED';
    err.status = 503;
    throw err;
  }
}

async function _api(method, path, body) {
  _assertConfigured();
  const res = await fetch(`${API_BASE}/library/${LIBRARY_ID}${path}`, {
    method,
    headers: {
      AccessKey: API_KEY,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* Bunny devuelve texto en algunos errores */ }
  if (!res.ok) {
    const err = new Error(`Bunny ${method} ${path} → ${res.status}: ${text.slice(0, 200)}`);
    err.status = res.status;
    err.code = 'BUNNY_API_ERROR';
    throw err;
  }
  return json;
}

/** Crea el objeto de vídeo (aún sin bytes) y devuelve su guid. */
async function createVideo(title) {
  const clean = String(title || 'untitled').slice(0, 200);
  const body = { title: clean };
  if (COLLECTION_ID) body.collectionId = COLLECTION_ID;
  const v = await _api('POST', '/videos', body);
  logger.info('[bunny] vídeo creado', { guid: v.guid, title: clean, collectionId: COLLECTION_ID || null });
  return v;
}

/**
 * Crea la sesión TUS en Bunny (POST al endpoint) y devuelve la URL de subida.
 * Se llama desde el servidor para que el cliente nunca toque TUS directamente.
 */
async function initTusUpload(videoGuid, fileSize) {
  _assertConfigured();
  const expiration = Math.floor(Date.now() / 1000) + TUS_EXPIRY_SECONDS;
  const signature = crypto
    .createHash('sha256')
    .update(`${LIBRARY_ID}${API_KEY}${expiration}${videoGuid}`)
    .digest('hex');
  const res = await fetch(TUS_ENDPOINT, {
    method: 'POST',
    headers: {
      VideoId: videoGuid,
      LibraryId: String(LIBRARY_ID),
      AuthorizationSignature: signature,
      AuthorizationExpire: String(expiration),
      'Tus-Resumable': '1.0.0',
      'Upload-Length': String(fileSize),
      'Content-Length': '0',
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`TUS init failed: ${res.status} — ${body.slice(0, 200)}`);
    err.status = 502;
    err.code = 'BUNNY_TUS_INIT_FAILED';
    throw err;
  }
  const rawLocation = res.headers.get('Location');
  if (!rawLocation) {
    const err = new Error('TUS init: Bunny did not return a Location header');
    err.status = 502;
    err.code = 'BUNNY_TUS_NO_LOCATION';
    throw err;
  }
  // Bunny returns a relative path (/tusupload/...). Node.js fetch requires absolute URLs.
  const location = rawLocation.startsWith('http') ? rawLocation : `https://video.bunnycdn.com${rawLocation}`;
  logger.info('[bunny] TUS upload iniciado', { guid: videoGuid, fileSize, location });
  return location;
}

/**
 * Envía un chunk al endpoint TUS de Bunny.
 * @param {string} tusUrl    URL de subida devuelta por initTusUpload.
 * @param {Buffer} buffer    Bytes del chunk.
 * @param {number} offset    Offset en bytes donde empieza este chunk.
 * @param {string} videoGuid GUID del vídeo — Bunny exige auth en cada PATCH.
 * @returns {number}         Nuevo offset confirmado por Bunny.
 */
async function patchTusChunk(tusUrl, buffer, offset, videoGuid) {
  _assertConfigured();
  const expiration = Math.floor(Date.now() / 1000) + TUS_EXPIRY_SECONDS;
  const signature = crypto
    .createHash('sha256')
    .update(`${LIBRARY_ID}${API_KEY}${expiration}${videoGuid}`)
    .digest('hex');
  const res = await fetch(tusUrl, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/offset+octet-stream',
      'Upload-Offset': String(offset),
      'Tus-Resumable': '1.0.0',
      'Content-Length': String(buffer.length),
      VideoId: videoGuid,
      LibraryId: String(LIBRARY_ID),
      AuthorizationSignature: signature,
      AuthorizationExpire: String(expiration),
    },
    body: buffer,
  });
  if (res.status !== 204 && !res.ok) {
    const body = await res.text().catch(() => '');
    logger.error('[bunny] TUS PATCH failed', {
      guid: videoGuid, offset, chunkSize: buffer.length,
      bunnyStatus: res.status, bunnyBody: body.slice(0, 300),
      tusUrl,
    });
    const err = new Error(`TUS patch failed at offset ${offset}: ${res.status} — ${body.slice(0, 200)}`);
    err.status = 502;
    err.code = 'BUNNY_TUS_PATCH_FAILED';
    throw err;
  }
  logger.info('[bunny] TUS chunk OK', { guid: videoGuid, offset, chunkSize: buffer.length, newUploadOffset: res.headers.get('Upload-Offset') });
  const newOffset = parseInt(res.headers.get('Upload-Offset') || String(offset + buffer.length), 10);
  return newOffset;
}

async function getVideo(guid) {
  return _api('GET', `/videos/${encodeURIComponent(guid)}`);
}

async function deleteVideo(guid) {
  await _api('DELETE', `/videos/${encodeURIComponent(guid)}`);
  logger.info('[bunny] vídeo borrado', { guid });
  return true;
}

/**
 * ¿Está listo para reproducir? Bunny transcodifica en background; un slot de
 * 2 h tarda un buen rato. status 4 = Finished, 5 = Error.
 */
function isReady(video) {
  return Number(video?.status) === 4;
}
function hasFailed(video) {
  return Number(video?.status) === 5;
}

/**
 * Genera un token CDN firmado para el directorio del vídeo (/{guid}/).
 * Firmar el directorio (no un archivo específico) permite que el mismo token
 * autorice la playlist maestra, los sub-manifiestos (360p/video.m3u8…) y los
 * segmentos .ts que HLS.js descarga en paralelo, sin necesidad de firmar
 * cada URL individualmente.
 */
function _signDirToken(guid, expires, tokenKey) {
  const dirPath = `/${guid}/`;
  return crypto
    .createHash('sha256')
    .update(`${tokenKey}${dirPath}${expires}`)
    .digest('base64')
    .replace(/\n/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

function getPlaybackUrl(guid, { expirySeconds = PLAYBACK_EXPIRY_SECONDS, libraryId } = {}) {
  _assertConfigured();
  const { cdnHost, tokenKey } = _cdnConfig(libraryId);
  const file = `/${guid}/playlist.m3u8`;
  if (!tokenKey) return `https://${cdnHost}${file}`;
  const expires = Math.floor(Date.now() / 1000) + expirySeconds;
  const token = _signDirToken(guid, expires, tokenKey);
  return `https://${cdnHost}${file}?token=${token}&expires=${expires}`;
}

function getThumbnailUrl(guid, { expirySeconds = PLAYBACK_EXPIRY_SECONDS, libraryId } = {}) {
  _assertConfigured();
  const { cdnHost, tokenKey } = _cdnConfig(libraryId);
  const file = `/${guid}/thumbnail.jpg`;
  if (!tokenKey) return `https://${cdnHost}${file}`;
  const expires = Math.floor(Date.now() / 1000) + expirySeconds;
  const token = _signDirToken(guid, expires, tokenKey);
  return `https://${cdnHost}${file}?token=${token}&expires=${expires}`;
}

module.exports = {
  isConfigured,
  createVideo,
  initTusUpload,
  patchTusChunk,
  getVideo,
  deleteVideo,
  isReady,
  hasFailed,
  getPlaybackUrl,
  getThumbnailUrl,
};
