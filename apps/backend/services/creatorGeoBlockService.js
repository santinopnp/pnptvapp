'use strict';

const { query } = require('../config/postgres');
const redis = require('../config/redis');
// geoip-lite is installed at the monorepo root
const geoip = require('geoip-lite');

/**
 * Get the real client IP from a request object, handling x-forwarded-for.
 */
function getIpFromReq(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || '';
}

/**
 * Resolve a country code from an IP address.
 * Result is cached in Redis for 1 hour.
 * Redis keyPrefix is 'pnpapp:' — so 'cgb:ip:{ip}' becomes 'pnpapp:cgb:ip:{ip}'.
 *
 * @param {string} ip
 * @returns {Promise<string|null>} ISO-3166-1 alpha-2 country code, or null if unknown
 */
async function getCountry(ip) {
  if (!ip) return null;
  const key = `cgb:ip:${ip}`;
  try {
    const cached = await redis.get(key);
    if (cached !== null) return cached || null;
  } catch { /* Redis down — fall through to geoip lookup */ }

  const geo = geoip.lookup(ip);
  const country = geo?.country || '';
  try {
    await redis.set(key, country, 'EX', 3600);
  } catch { /* non-fatal */ }
  return country || null;
}

/**
 * Get the array of excluded countries for a creator (from users.geo_excluded_countries).
 * Cached 5 minutes in Redis.
 *
 * @param {string} creatorId
 * @returns {Promise<string[]>}
 */
async function getExcludedCountries(creatorId) {
  if (!creatorId) return [];
  const key = `cgb:excl:${creatorId}`;
  try {
    const cached = await redis.get(key);
    if (cached !== null) return JSON.parse(cached);
  } catch { /* fall through */ }

  const { rows } = await query(
    'SELECT geo_excluded_countries FROM users WHERE id=$1::text',
    [String(creatorId)]
  );
  const arr = rows[0]?.geo_excluded_countries || [];
  try {
    await redis.set(key, JSON.stringify(arr), 'EX', 300);
  } catch { /* non-fatal */ }
  return arr;
}

/**
 * Invalidate the cached excluded-countries list for a creator.
 * Call after updating users.geo_excluded_countries.
 *
 * @param {string} creatorId
 */
async function invalidateCreatorCache(creatorId) {
  if (!creatorId) return;
  try {
    await redis.del(`cgb:excl:${creatorId}`);
  } catch { /* non-fatal */ }
}

/**
 * Check whether a permanent DM-exception exists for a given creator → user pair.
 * Stored as a Redis set: 'pnpapp:cgb:exc:{creatorId}' → set of userId strings.
 *
 * @param {string} creatorId
 * @param {string} userId
 * @returns {Promise<boolean>}
 */
async function isException(creatorId, userId) {
  if (!creatorId || !userId) return false;
  try {
    return !!(await redis.sismember(`cgb:exc:${creatorId}`, String(userId)));
  } catch { return false; }
}

/**
 * Grant a permanent DM exception so that `userId` can always see `creatorId`'s
 * content, regardless of their IP country.
 * This is called when the creator proactively DMs the user.
 *
 * @param {string} creatorId
 * @param {string} userId
 */
async function addException(creatorId, userId) {
  if (!creatorId || !userId) return;
  try {
    await redis.sadd(`cgb:exc:${creatorId}`, String(userId));
  } catch { /* non-fatal — gate still open on exception check failure */ }
}

/**
 * Returns true if userId has role 'admin' or 'superadmin'. Cached 5 min.
 */
async function isAdmin(userId) {
  if (!userId) return false;
  const key = `cgb:admin:${userId}`;
  try {
    const cached = await redis.get(key);
    if (cached !== null) return cached === '1';
  } catch { /* fall through */ }
  const { rows } = await query(
    "SELECT 1 FROM users WHERE id=$1::text AND role IN ('admin','superadmin') LIMIT 1",
    [String(userId)]
  );
  const result = rows.length > 0;
  try {
    await redis.set(key, result ? '1' : '0', 'EX', 300);
  } catch { /* non-fatal */ }
  return result;
}

/**
 * Core gate: should a request with this IP be blocked from seeing creatorId?
 *
 * Returns true  → block (HTTP 451)
 * Returns false → allow (fall through)
 *
 * Never throws — fails open so a Redis or DB hiccup never breaks requests.
 *
 * @param {string}      creatorId          — The creator being requested
 * @param {object}      req                — Express request (used for IP)
 * @param {string|null} requestingUserId   — Authenticated viewer's ID (for exception check)
 * @returns {Promise<boolean>}
 */
async function isBlocked(creatorId, req, requestingUserId) {
  try {
    const excluded = await getExcludedCountries(creatorId);
    if (!excluded.length) return false;

    if (requestingUserId) {
      // The content's own author always bypasses
      if (String(requestingUserId) === String(creatorId)) return false;

      // Explicit DM exception
      if (await isException(creatorId, requestingUserId)) return false;

      // Admins and superadmins bypass all geo blocks
      if (await isAdmin(requestingUserId)) return false;

      // Creators who have geo exclusions themselves are never blocked
      const requesterExcluded = await getExcludedCountries(String(requestingUserId));
      if (requesterExcluded.length > 0) return false;
    }

    const ip = getIpFromReq(req);
    const country = await getCountry(ip);
    if (!country) return false; // unknown IP → fail open

    return excluded.includes(country);
  } catch {
    return false; // fail open
  }
}

/**
 * Returns the Set of creator IDs that should be hidden from the IP in `req`.
 * Used to post-filter feed/channel list results without per-post DB queries.
 *
 * Result is cached 5 minutes per country code in Redis.
 * Never throws — returns empty Set on any error.
 *
 * @param {object}      req               — Express request (used for IP)
 * @param {string|null} requestingUserId  — Authenticated viewer's ID (optional)
 * @returns {Promise<Set<string>>}
 */
async function getBlockedCreatorIds(req, requestingUserId) {
  try {
    // Creators who have geo exclusions themselves see everything unfiltered
    if (requestingUserId) {
      const selfExcluded = await getExcludedCountries(String(requestingUserId));
      if (selfExcluded.length > 0) return new Set();
    }

    const ip = getIpFromReq(req);
    const country = await getCountry(ip);
    if (!country) return new Set();

    const key = `cgb:by_country:${country}`;
    try {
      const cached = await redis.get(key);
      if (cached !== null) return new Set(JSON.parse(cached));
    } catch { /* fall through to DB */ }

    const { rows } = await query(
      'SELECT id FROM users WHERE $1 = ANY(geo_excluded_countries)',
      [country]
    );
    const ids = rows.map(r => String(r.id));
    try {
      await redis.set(key, JSON.stringify(ids), 'EX', 300);
    } catch { /* non-fatal */ }

    return new Set(ids);
  } catch {
    return new Set(); // fail open
  }
}

module.exports = {
  isBlocked,
  addException,
  isException,
  getBlockedCreatorIds,
  getExcludedCountries,
  invalidateCreatorCache,
  getIpFromReq,
};
