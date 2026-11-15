'use strict';

/**
 * callMagicLinkService — one-shot signed tokens for /private-call/:bookingId.
 *
 * Problem this solves: /api/creator/services/bookings/:id/livekit-token is
 * session-gated. Users clicking a link from email/Telegram/Slack usually have
 * no pnptv.app session in that browser → 401 → PrivateCall page errors out.
 *
 * Magic token is signed HS256 over `{bookingId, userId, exp}` with SESSION_SECRET.
 * The endpoint accepts it via `?t=` and lets that single bookingId+userId through.
 * TTL is bounded at the issue site (default 2h); server rejects anything past exp.
 */

const crypto = require('crypto');

const SECRET = process.env.SESSION_SECRET || '';
if (!SECRET) {
  // Not throwing at require time — some workers import this with no need to
  // sign/verify. Callers get a thrown error if they try to use it.
}

function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

function sign(payload) {
  if (!SECRET) throw new Error('SESSION_SECRET not set — cannot sign magic token');
  const body = b64urlEncode(JSON.stringify(payload));
  const mac = crypto.createHmac('sha256', SECRET).update(body).digest();
  return `${body}.${b64urlEncode(mac)}`;
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function verify(token) {
  if (!SECRET || typeof token !== 'string' || !token.includes('.')) return null;
  const [body, macB64] = token.split('.');
  if (!body || !macB64) return null;
  let expected;
  try {
    expected = crypto.createHmac('sha256', SECRET).update(body).digest();
  } catch { return null; }
  let given;
  try { given = b64urlDecode(macB64); } catch { return null; }
  if (!constantTimeEqual(expected, given)) return null;
  let payload;
  try { payload = JSON.parse(b64urlDecode(body).toString('utf8')); } catch { return null; }
  if (!payload || typeof payload !== 'object') return null;
  if (!payload.exp || Date.now() / 1000 > payload.exp) return null;
  return payload;
}

/**
 * Generate a magic token for a specific user to join a specific booking.
 * @param {{bookingId: string, userId: string, ttlSec?: number}} opts
 * @returns {string}
 */
function generate({ bookingId, userId, ttlSec = 2 * 60 * 60 }) {
  if (!bookingId || !userId) throw new Error('bookingId and userId required');
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  return sign({ bookingId: String(bookingId), userId: String(userId), exp });
}

/**
 * Verify a magic token against an expected bookingId. Returns the userId
 * embedded in the token or null if invalid/expired/wrong booking.
 */
function verifyForBooking(token, expectedBookingId) {
  const payload = verify(token);
  if (!payload) return null;
  if (String(payload.bookingId) !== String(expectedBookingId)) return null;
  return String(payload.userId);
}

module.exports = { generate, verifyForBooking };
