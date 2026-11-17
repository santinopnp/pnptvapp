const { query } = require('../../../config/postgres');
const logger = require('../../../utils/logger');
const crypto = require('crypto');
const axios = require('axios');
const { v4: uuidv4 } = require('uuid');
const emailService = require('../../../services/emailservice');
const { getRedis } = require('../../../config/redis');
const sharp = require('sharp');
const path = require('path');
const fs = require('fs').promises;
const FileType = require('../../utils/fileType');
const { generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse } = require('@simplewebauthn/server');

// ── Enforced follows (shared service) ────────────────────────────────────────
const { enforceDefaultFollows } = require('../../../services/followService');
const AuthentikService = require('../../../services/authentikService');
const XOAuthService = require('../../../services/xOAuthService');
const PlatformBanService = require('../../../services/platformBanService');

// ── Helpers ──────────────────────────────────────────────────────────────────

function normalizeOrigin(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function getCanonicalWebOrigin() {
  // WEBAPP_ORIGIN may be a comma-separated list of allowed origins — take only
  // the first entry as the canonical redirect/link base URL.
  const raw = (process.env.WEBAPP_ORIGIN || process.env.BOT_WEBHOOK_DOMAIN || '').split(',')[0];
  return normalizeOrigin(raw) || 'https://pnptv.app';
}

function canonicalWebUrl(pathname) {
  const suffix = String(pathname || '/').startsWith('/') ? String(pathname || '/') : `/${pathname}`;
  return `${getCanonicalWebOrigin()}${suffix}`;
}

function redirectToCanonicalApp(res) {
  return res.redirect('https://pnptv.app');
}

// AES-256-GCM token encryption — matches xShareController.js
function encryptXToken(plaintext) {
  const raw = process.env.ENCRYPTION_KEY;
  if (!raw || !/^[0-9a-fA-F]{64}$/.test(raw)) return null;
  const key = Buffer.from(raw, 'hex');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return JSON.stringify({ data: encrypted, iv: iv.toString('hex'), authTag });
}

function redirectToCanonicalAuthError(res) {
  return res.redirect('https://pnptv.app/?error=auth_failed');
}

function generatePnptvId() {
  return uuidv4();
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key.toString('hex'))))
  );
  return `${salt}:${hash}`;
}

async function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const hashBuf = Buffer.from(hash, 'hex');
  const derivedBuf = await new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key)))
  );
  return crypto.timingSafeEqual(hashBuf, derivedBuf);
}

async function createWebUser({ id, firstName, lastName, username, email, passwordHash, telegramId, twitterHandle, xId, photoFileId } = {}) {
  const userId = id || uuidv4();
  const pnptvId = generatePnptvId();
  let baseUsername = username || (firstName ? `${firstName}${lastName ? `_${lastName}` : ''}`.replace(/[^a-zA-Z0-9_]/g, '_') : null);
  if (baseUsername) baseUsername = baseUsername.toUpperCase();

  // Resolve username uniqueness: try base, then base_2, base_3, etc.
  let displayName = baseUsername;
  if (displayName) {
    let suffix = 2;
    while (true) {
      const { rows: existing } = await query('SELECT id FROM users WHERE UPPER(username) = $1', [displayName]);
      if (existing.length === 0) break;
      displayName = `${baseUsername}_${suffix}`;
      suffix++;
      if (suffix > 999) { displayName = `${baseUsername}_${uuidv4().substring(0, 6)}`; break; }
    }
  }

  // Always ensure a username — fallback to pnptv_XXXXXX if nothing was derivable
  if (!displayName) {
    while (true) {
      const candidate = `PNPTV_${uuidv4().replace(/-/g, '').substring(0, 6).toUpperCase()}`;
      const { rows: exists } = await query('SELECT id FROM users WHERE UPPER(username) = $1', [candidate]);
      if (exists.length === 0) { displayName = candidate; break; }
    }
  }

  const { rows } = await query(
    `INSERT INTO users
       (id, pnptv_id, first_name, last_name, username, email, password_hash,
        telegram, twitter, x_user_id, photo_file_id, subscription_status, tier, role,
        terms_accepted, is_active, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'free','free','user',false,true,NOW(),NOW())
     RETURNING id, pnptv_id, first_name, last_name, username, email,
               subscription_status, tier, terms_accepted, photo_file_id, bio, language,
               telegram, twitter, x_id, role`,
    [userId, pnptvId, firstName || 'User', lastName || null, displayName || null,
     email || null, passwordHash || null, telegramId || null, twitterHandle || null, xId || null, photoFileId || null]
  );
  return rows[0];
}

/**
 * Find existing user by any identity field, or create a new one.
 * Implements account linking: if a matching user is found by email, telegramId, or xHandle,
 * the missing identity fields are filled in (linked) on that existing record.
 *
 * @param {object} opts
 * @param {string} [opts.telegramId]
 * @param {string} [opts.twitterHandle]
 * @param {string} [opts.xId]        - numeric X user ID (more stable than handle)
 * @param {string} [opts.email]
 * @param {string} [opts.firstName]
 * @param {string} [opts.lastName]
 * @param {string} [opts.username]
 * @param {string} [opts.photoFileId]
 * @returns {{ user: object, isNew: boolean }}
 */
async function findOrLinkUser({ telegramId, twitterHandle, xId, email, firstName, lastName, username, photoFileId, ip } = {}) {
  const RETURN_COLS = `id, pnptv_id, first_name, last_name, username, email,
    subscription_status, tier, terms_accepted, photo_file_id, bio, language, telegram, twitter, x_id, role, is_pnptv_fam`;

  let user = null;

  // 1. Lookup priority: telegramId > xId > twitterHandle > email
  if (telegramId) {
    // First: look up by telegram column (new-style users) — include soft-deleted so returning users can log back in
    const { rows: byTelegram } = await query(
      `SELECT ${RETURN_COLS}, is_deleted FROM users WHERE telegram = $1 LIMIT 1`,
      [String(telegramId)]
    );
    if (byTelegram.length > 0) {
      if (byTelegram[0].is_deleted) {
        await query(`UPDATE users SET is_deleted = false, updated_at = NOW() WHERE id = $1`, [byTelegram[0].id]).catch(() => {});
        byTelegram[0].is_deleted = false;
      }
      user = byTelegram[0];
    } else {
      // Legacy: old bot users had the Telegram numeric ID as their primary key (id column)
      const { rows: byId } = await query(
        `SELECT ${RETURN_COLS}, is_deleted FROM users WHERE id = $1 LIMIT 1`,
        [String(telegramId)]
      );
      if (byId.length > 0) {
        if (byId[0].is_deleted) {
          await query(`UPDATE users SET is_deleted = false, updated_at = NOW() WHERE id = $1`, [byId[0].id]).catch(() => {});
          byId[0].is_deleted = false;
        }
        user = byId[0];
        // Migrate: backfill telegram column so future lookups are consistent
        if (!user.telegram) {
          await query(
            `UPDATE users SET telegram = $1, updated_at = NOW() WHERE id = $2`,
            [String(telegramId), user.id]
          ).catch(() => {});
          user.telegram = String(telegramId);
        }
      }
    }
  }

  // X-identity lookups include soft-deleted accounts so returning users can
  // log back in. If found as soft-deleted, restore them immediately.
  if (!user && xId) {
    const { rows } = await query(`SELECT ${RETURN_COLS}, is_deleted FROM users WHERE x_id = $1 LIMIT 1`, [String(xId)]);
    if (rows.length > 0) {
      if (rows[0].is_deleted) {
        await query(`UPDATE users SET is_deleted = false, updated_at = NOW() WHERE id = $1`, [rows[0].id]).catch(() => {});
      }
      user = rows[0];
    }
  }

  if (!user && xId) {
    const { rows } = await query(`SELECT ${RETURN_COLS}, is_deleted FROM users WHERE x_user_id = $1 LIMIT 1`, [String(xId)]);
    if (rows.length > 0) {
      if (rows[0].is_deleted) {
        await query(`UPDATE users SET is_deleted = false, updated_at = NOW() WHERE id = $1`, [rows[0].id]).catch(() => {});
      }
      user = rows[0];
    }
  }

  if (!user && twitterHandle) {
    const { rows } = await query(`SELECT ${RETURN_COLS} FROM users WHERE (twitter = $1 OR x_username = $1) AND is_deleted = false`, [twitterHandle]);
    if (rows.length > 0) user = rows[0];
  }

  if (!user && email) {
    const { rows } = await query(`SELECT ${RETURN_COLS} FROM users WHERE email = $1 AND is_deleted = false`, [email.toLowerCase().trim()]);
    if (rows.length > 0) user = rows[0];
  }

  if (user) {
    // Link any missing identity fields onto the existing user record
    const updates = [];
    const vals = [];
    let idx = 1;

    if (telegramId && !user.telegram) {
      updates.push(`telegram = $${idx++}`);
      vals.push(String(telegramId));
    }
    if (twitterHandle && !user.twitter) {
      updates.push(`twitter = $${idx++}`);
      vals.push(twitterHandle);
    }
    if (xId && !user.x_user_id) {
      updates.push(`x_user_id = $${idx++}`);
      vals.push(String(xId));
    }
    if (photoFileId && !user.photo_file_id) {
      updates.push(`photo_file_id = $${idx++}`);
      vals.push(photoFileId);
    }

    if (updates.length > 0) {
      vals.push(user.id);
      const { rows: updated } = await query(
        `UPDATE users SET ${updates.join(', ')}, updated_at = NOW() WHERE id = $${idx} RETURNING ${RETURN_COLS}`,
        vals
      );
      if (updated.length > 0) {
        user = updated[0];
        logger.info(`Linked identity fields to existing user ${user.id}: ${updates.join(', ')}`);
      }
    }

    return { user, isNew: false };
  }

  // No match — check IP ban before creating a new account
  if (ip) {
    const cleanIp = ip.replace(/^::ffff:/, '');
    const ipBan = await PlatformBanService.isIpBanned(cleanIp);
    if (ipBan) {
      logger.warn('findOrLinkUser: IP-banned address attempted new registration', { ip: cleanIp, reason: ipBan.reason });
      return { user: null, isNew: false, ipBanned: true };
    }
  }

  // Guard against the race condition where two concurrent first-logins for the
  // same Telegram ID both pass the SELECT above and both try to INSERT: the
  // loser gets a 23505 unique violation — fetch the row the winner just created.
  let newUser;
  try {
    newUser = await createWebUser({ telegramId, twitterHandle, xId, email, firstName, lastName, username, photoFileId });
  } catch (err) {
    if (err.code === '23505') {
      if (telegramId) {
        const { rows: racedUser } = await query(
          `SELECT ${RETURN_COLS} FROM users WHERE telegram = $1 LIMIT 1`,
          [String(telegramId)]
        );
        if (racedUser.length > 0) {
          if (racedUser[0].is_deleted) {
            await query(`UPDATE users SET is_deleted = false, updated_at = NOW() WHERE id = $1`, [racedUser[0].id]).catch(() => {});
            racedUser[0].is_deleted = false;
          }
          return { user: racedUser[0], isNew: false };
        }
      }
      if (xId) {
        // x_id or x_user_id already exists — could be soft-deleted or a race condition.
        // Restore is_deleted if needed so the user can log back in.
        const { rows: racedUser } = await query(
          `SELECT ${RETURN_COLS} FROM users WHERE (x_id = $1 OR x_user_id = $1) LIMIT 1`,
          [String(xId)]
        );
        if (racedUser.length > 0) {
          if (racedUser[0].is_deleted) {
            await query(`UPDATE users SET is_deleted = false, updated_at = NOW() WHERE id = $1`, [racedUser[0].id]).catch(() => {});
            racedUser[0].is_deleted = false;
          }
          return { user: racedUser[0], isNew: false };
        }
      }
    }
    throw err;
  }
  return { user: newUser, isNew: true };
}

function buildSession(user, extra = {}) {
  return {
    id: user.id,
    pnptvId: user.pnptv_id,
    username: user.username,
    displayName: user.first_name || user.username || 'Member',
    firstName: user.first_name,
    lastName: user.last_name,
    subscriptionStatus: user.subscription_status,
    tier: user.tier || 'free',
    acceptedTerms: user.terms_accepted,
    photoUrl: user.photo_file_id,
    bio: user.bio,
    language: user.language,
    role: user.role || 'user',
    is_pnptv_fam: !!user.is_pnptv_fam,
    creator_status: user.creator_status || 'none',
    creator_locked: user.creator_locked === true,
    contentDisclaimer: user.content_disclaimer || false,
    // X identity
    xHandle: user.twitter || user.x_username || extra.xHandle || null,
    // Auth method flags
    auth_methods: {
      telegram: !!(user.telegram),
      x: !!(user.twitter || user.x_user_id || user.x_id || extra.xHandle),
    },
    last_login_method: extra.last_login_method || user.last_login_method || null,
    sessionCreatedAt: Date.now(),
    ...extra,
  };
}

function setSessionCookieDuration(session, rememberMe = false) {
  if (!session?.cookie) return;
  const dayMs = 24 * 60 * 60 * 1000;
  session.cookie.maxAge = rememberMe ? 365 * dayMs : 90 * dayMs;
}

// ── Unified service provisioning (fire-and-forget) ──────────────────────────
// Called after every successful login to ensure all dependent services are set up.
// Authentik is the source of truth; Matrix and default follows are provisioned.
function provisionAllServices(user) {
  setImmediate(async () => {
    const userId = user.id;
    // 1. Matrix — DMs and hangout chat rooms
    try {
      // Matrix provisioning removed
      logger.info(`[Provision] Matrix provisioned for user ${userId}`);
    } catch (err) {
      logger.warn(`[Provision] Matrix failed for user ${userId}: ${err.message}`);
    }

    // 2. PNPtv fam pending-handle claim (idempotent — no-op if not on list)
    try {
      const pnpFamService = require('../../../services/pnpFamService');
      await pnpFamService.resolvePendingHandleOnSignup(userId, user.username);
    } catch (err) {
      logger.warn(`[Provision] pnp-fam resolve failed for user ${userId}: ${err.message}`);
    }

    // 3. Claim any Privy checkout payments that were recorded against this
    //    user's email but not linked (user wasn't logged in during checkout).
    try {
      const { claimPendingCheckoutPayments } = require('../../../services/privyCheckoutService');
      await claimPendingCheckoutPayments(userId, user.email || null);
    } catch (err) {
      logger.warn(`[Provision] checkout claim failed for user ${userId}: ${err.message}`);
    }
  });
}

// ── Telegram Login Widget verification ───────────────────────────────────────

function verifyTelegramAuth(data) {
  const botToken = process.env.BOT_TOKEN;
  if (!botToken) {
    logger.error('BOT_TOKEN not configured');
    return false;
  }

  // Convert all values to strings and remove hash
  const { hash, ...rest } = data;
  if (!hash) {
    logger.error('No hash in Telegram data');
    return false;
  }

  // Sort keys alphabetically and build check string exactly as Telegram expects
  const dataKeys = Object.keys(rest)
    .sort()
    .filter(k => rest[k] !== undefined && rest[k] !== null && rest[k] !== '');

  const checkString = dataKeys
    .map(k => `${k}=${rest[k]}`)
    .join('\n');

  logger.info('Telegram auth verification debug:', {
    botToken: botToken.substring(0, 10) + '...***',
    dataKeys,
    checkStringPreview: checkString.substring(0, 150) + (checkString.length > 150 ? '...' : ''),
    receivedHash: hash.substring(0, 20) + '...',
  });

  // Create secret key from bot token SHA256 hash
  const secretKey = crypto.createHash('sha256').update(botToken).digest();

  // Calculate HMAC-SHA256
  const calculatedHash = crypto.createHmac('sha256', secretKey).update(checkString).digest('hex');

  logger.info('Hash comparison:', {
    calculated: calculatedHash.substring(0, 20) + '...',
    received: hash.substring(0, 20) + '...',
    match: calculatedHash === hash,
  });

  const calcBuf = Buffer.from(calculatedHash, 'hex');
  const hashBuf = Buffer.from(hash, 'hex');
  if (calcBuf.length !== hashBuf.length || !crypto.timingSafeEqual(calcBuf, hashBuf)) {
    logger.warn('Hash mismatch in Telegram auth - possible domain not set in BotFather', {
      userId: rest.id,
      hashLength: hash.length,
      calculatedLength: calculatedHash.length,
    });
    return false;
  }

  // Verify auth_date is fresh (within 24 hours)
  const authDate = parseInt(data.auth_date, 10);
  if (isNaN(authDate)) {
    logger.warn('Invalid auth_date in Telegram data');
    return false;
  }

  const timeDiff = Math.floor(Date.now() / 1000) - authDate;
  logger.info('Auth time check:', { authDate, currentTime: Math.floor(Date.now() / 1000), timeDiff, maxAge: 86400 });

  if (timeDiff > 86400 || timeDiff < -300) { // Allow 5 min clock skew
    logger.warn('Telegram auth expired or time skew', { timeDiff, maxAge: 86400 });
    return false;
  }

  logger.info('Telegram auth verified successfully');
  return true;
}

// ── X OAuth PKCE helpers ──────────────────────────────────────────────────────

const b64url = (buf) =>
  buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

// ── Telegram Deep Link Login ─────────────────────────────────────────────────

const TELEGRAM_LOGIN_PREFIX = 'tg_login:';
const TELEGRAM_LOGIN_TTL = 600; // 10 minutes — gives mobile users time to app-switch to Telegram and back

/**
 * POST /api/webapp/auth/telegram/token
 * Generate a login token for Telegram deep link flow.
 * Returns a token and the t.me deep link URL.
 */
const telegramGenerateToken = async (req, res) => {
  try {
    // Generate UUID v4 token for Telegram login session
    const token = uuidv4();
    const redis = getRedis();
    // Store token with 'pending' sentinel. The 36-char UUID is the sole proof of
    // ownership — no session binding so iOS Safari app-switches don't break polling.
    await redis.set(`${TELEGRAM_LOGIN_PREFIX}${token}`, 'pending', 'EX', TELEGRAM_LOGIN_TTL);

    const botUsername = process.env.BOT_USERNAME || 'PNPLatinoTV_Bot';
    // Create deep link for Telegram authentication
    const deepLink = `https://t.me/${botUsername}?start=weblogin_${token}`;

    logger.info(`[Telegram Auth] Generated token: ${token.substring(0, 8)}...`);
    return res.json({ success: true, token, deepLink });
  } catch (error) {
    logger.error('Telegram token generation error:', error);
    return res.status(500).json({ error: 'Failed to generate login token' });
  }
};

/**
 * GET /api/webapp/auth/telegram/check?token=xxx
 * Poll endpoint: checks if the bot has verified the token.
 */
const telegramCheckToken = async (req, res) => {
  // Prevent browser caching — every poll must hit the server
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');

  try {
    const { token } = req.query;
    if (!token) return res.status(400).json({ authenticated: false, error: 'Missing token' });

    const redis = getRedis();

    // Plain GET, no delete-on-read. This used to be an atomic get-and-delete
    // ("only one poll ever consumes it"), but that made the flow unrecoverable
    // on mobile: the app-switch to Telegram and back is exactly the moment a
    // request is most likely to get dropped (backgrounding mid-fetch, Wi-Fi/
    // cellular handoff). If THAT poll happened to be the one that read and
    // deleted the confirmed value but its response never reached the client
    // (frozen tab, dropped connection), the token was gone from Redis and
    // every later poll — including the visibilitychange-triggered retry —
    // saw nothing, so the user just sat on "Waiting for Telegram…" until the
    // 3-minute client timeout with no way to recover short of starting over.
    // Login processing below is idempotent (finds-or-links the same user,
    // regenerates the same session) so leaving the confirmed value in place
    // and letting it expire on its own 300s TTL is safe — it just means a
    // lost response can be recovered by the next poll instead of being fatal.
    const data = await redis.get(`${TELEGRAM_LOGIN_PREFIX}${token}`);

    if (!data || data === 'pending') {
      return res.json({ authenticated: false });
    }

    // data contains the user JSON set by the bot handler
    const telegramUser = JSON.parse(data);

    const telegramId = String(telegramUser.id);

    if (telegramId === '8599671840') {
      logger.warn('[auth] Blocked Telegram deep-link login for compromised account 8599671840 (owner-requested lockout)');
      return res.status(403).json({ authenticated: false, error: 'account_locked' });
    }

    // Authentik sync — source of truth for identity
    const authentikResult = await AuthentikService.syncTelegramUser(telegramUser);
    const pnptvId = authentikResult?.uuid;
    if (pnptvId) {
      logger.info(`[DeepLink] Authentik synced for Telegram ${telegramId}: ${pnptvId}`);
    } else {
      logger.warn(`[DeepLink] Authentik sync failed for Telegram ${telegramId}, continuing login`);
    }

    const { user, isNew, ipBanned: deepLinkIpBanned } = await findOrLinkUser({
      telegramId,
      firstName: telegramUser.first_name,
      lastName: telegramUser.last_name,
      username: telegramUser.username,
      photoFileId: telegramUser.photo_url || null,
      ip: req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress,
    });

    if (deepLinkIpBanned) {
      return redirectToCanonicalAuthError(res);
    }

    // Persist Authentik UUID if available and not yet stored
    if (pnptvId && (!user.pnptv_id || user.pnptv_id !== pnptvId)) {
      query('UPDATE users SET pnptv_id = $1, updated_at = NOW() WHERE id = $2 AND NOT EXISTS (SELECT 1 FROM users WHERE pnptv_id = $1 AND id != $2)', [pnptvId, user.id]).catch(() => {});
      user.pnptv_id = pnptvId;
    }

    if (isNew) {
      logger.info(`Created new user via Telegram deep link: ${user.id} (@${user.username})`);
    } else {
      logger.info(`Existing user login via Telegram deep link: ${user.id} (@${user.username})`);
    }

    query(`UPDATE users SET last_login_at = NOW(), last_login_method = 'deep_link', updated_at = NOW() WHERE id = $1`, [user.id]).catch(() => {});
    const deepLinkSessionData = buildSession(user, { photoUrl: telegramUser.photo_url || user.photo_file_id, last_login_method: 'deep_link' });
    await new Promise((resolve, reject) =>
      req.session.regenerate(err => (err ? reject(err) : resolve()))
    );
    req.session.user = deepLinkSessionData;
    await new Promise((resolve, reject) =>
      req.session.save(err => (err ? reject(err) : resolve()))
    );

    // Provision all services (Matrix, default follows) — fire-and-forget
    provisionAllServices(user);

    logger.info(`Telegram deep link login: user ${user.id}`);
    return res.json({
      authenticated: true,
      user: { id: user.id, username: user.username },
      // Frontend uses this to route new/existing Telegram users without an
      // email through the same recovery-email step used for X (magic-link
      // recovery + marketing capture).
      emailNeeded: !user.email,
    });
  } catch (error) {
    logger.error('Telegram check token error:', error);
    return res.status(500).json({ authenticated: false, error: 'Server error' });
  }
};

/**
 * Called by the bot when it receives /start weblogin_TOKEN
 * Stores the Telegram user data in Redis so the poll endpoint can pick it up.
 */
const telegramConfirmLogin = async (telegramUser, token) => {
  try {
    const redis = getRedis();
    const key = `${TELEGRAM_LOGIN_PREFIX}${token}`;
    const exists = await redis.get(key);
    if (!exists) {
      logger.info('Telegram login token not found or expired', { token: String(token).substring(0, 8) + '...' });
      return false;
    }
    await redis.set(key, JSON.stringify(telegramUser), 'EX', 300); // 5 min to poll — matches webapp deadline so PWA users have time to switch back from Telegram
    logger.info(`Telegram login confirmed for token ${token.substring(0, 8)}...`);
    return true;
  } catch (error) {
    logger.error('Telegram confirm login error:', error);
    return false;
  }
};

// ── Magic-link sign-in ────────────────────────────────────────────────────────
// Passwordless email flow: user enters email → backend mints a token → sends
// link → user clicks → backend creates session. No user enumeration: the
// /start endpoint always returns success regardless of whether the email
// exists. Tokens are single-use, 15 min TTL, scoped to the specific user_id.

const MAGIC_LINK_PREFIX = 'magic_link:';
const MAGIC_LINK_TTL = 900; // 15 minutes

const APP_ORIGIN = () => getCanonicalWebOrigin();

const magicLinkStart = async (req, res) => {
  try {
    const rawEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!rawEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
      return res.status(400).json({ success: false, error: 'Invalid email address' });
    }

    // Look up user — but do NOT reveal whether the address exists.
    const result = await query(
      `SELECT id, first_name, language FROM users WHERE lower(email) = $1 AND is_deleted = false LIMIT 1`,
      [rawEmail]
    );

    if (result.rows.length > 0) {
      const user = result.rows[0];
      const token = crypto.randomBytes(32).toString('base64url');
      const rawReturnTo = typeof req.body?.return_to === 'string' ? req.body.return_to : '';
      const safeReturnTo = sanitizeReturnTo(rawReturnTo);
      const redis = getRedis();
      await redis.set(
        `${MAGIC_LINK_PREFIX}${token}`,
        JSON.stringify({ userId: user.id, email: rawEmail, returnTo: safeReturnTo }),
        'EX',
        MAGIC_LINK_TTL
      );

      const verifyUrl = new URL(`${APP_ORIGIN()}/api/webapp/auth/magic/verify`);
      verifyUrl.searchParams.set('token', token);
      if (safeReturnTo && safeReturnTo !== '/') {
        verifyUrl.searchParams.set('return_to', safeReturnTo);
      }
      const link = verifyUrl.toString();
      const lang = (user.language || 'en').toLowerCase().startsWith('es') ? 'es' : 'en';
      const subject = lang === 'es' ? 'Tu enlace de inicio de sesión PNPtv!' : 'Your PNPtv! sign-in link';
      const greeting = lang === 'es'
        ? `Hola ${user.first_name || ''},`
        : `Hi ${user.first_name || 'there'},`;
      const intro = lang === 'es'
        ? 'Toca el botón para iniciar sesión. El enlace expira en 15 minutos y solo se puede usar una vez.'
        : 'Tap the button to sign in. The link expires in 15 minutes and can only be used once.';
      const cta = lang === 'es' ? 'Iniciar sesión' : 'Sign in';
      const ignore = lang === 'es'
        ? 'Si no solicitaste este enlace, puedes ignorar este mensaje.'
        : "If you didn't request this link, you can safely ignore this email.";

      const html = `<!doctype html>
<html><body style="margin:0;padding:0;background:#0a0a14;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;color:#fff">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a14;padding:40px 20px">
    <tr><td align="center">
      <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px;background:#121220;border:1px solid rgba(255,255,255,0.08);border-radius:16px;padding:32px">
        <tr><td>
          <p style="margin:0 0 16px;font-size:14px;color:rgba(255,255,255,0.85)">${greeting}</p>
          <p style="margin:0 0 24px;font-size:14px;line-height:1.6;color:rgba(255,255,255,0.7)">${intro}</p>
          <p style="margin:0 0 24px;text-align:center">
            <a href="${link}" style="display:inline-block;padding:14px 32px;background:linear-gradient(135deg,#D4007A,#E69138);color:#fff;text-decoration:none;border-radius:12px;font-weight:700;font-size:14px">${cta}</a>
          </p>
          <p style="margin:24px 0 0;font-size:12px;color:rgba(255,255,255,0.45);line-height:1.5">${ignore}</p>
          <p style="margin:16px 0 0;font-size:11px;color:rgba(255,255,255,0.3);word-break:break-all">${link}</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

      try {
        await emailService.send({ to: rawEmail, subject, html });
        logger.info(`[magic-link] sent to user ${user.id} (${rawEmail.split('@')[1]})`);
      } catch (err) {
        logger.error('[magic-link] email send failed', { error: err.message });
        // Still respond success to avoid leaking existence; log for ops.
      }
    } else {
      logger.info(`[magic-link] start for unknown email — returning success anyway`);
    }

    return res.json({ success: true });
  } catch (error) {
    logger.error('[magic-link] start error', error);
    return res.status(500).json({ success: false, error: 'Could not send sign-in link' });
  }
};

// GET renders an interstitial that auto-POSTs. Email link-scanners (Hostinger,
// Outlook Safe Links, corporate AV, etc.) fetch the link before the user does;
// if we consumed the token on GET, the scanner would burn every link and the
// user's own click would 'expired'. Scanners don't execute JS or submit forms,
// so putting the actual consume behind POST keeps them from burning tokens.
const magicLinkVerify = async (req, res) => {
  const APP_URL = APP_ORIGIN();
  const fail = (code) => res.redirect(`${APP_URL}/login?magic_error=${code}`);
  try {
    const token = typeof req.query?.token === 'string' ? req.query.token : '';
    if (!token) return fail('missing');

    const redis = getRedis();
    const raw = await redis.get(`${MAGIC_LINK_PREFIX}${token}`);
    if (!raw) return fail('expired');

    // Also thread the return_to from the query string into the hidden form so
    // magicLinkConfirm can redirect there after session creation.
    const rawReturnToGet = typeof req.query?.return_to === 'string' ? req.query.return_to : '';
    const safeReturnToGet = sanitizeReturnTo(rawReturnToGet);
    const returnToInput = (safeReturnToGet && safeReturnToGet !== '/')
      ? `<input type="hidden" name="return_to" value="${safeReturnToGet.replace(/"/g, '&quot;')}">`
      : '';

    const safeToken = token.replace(/[^A-Za-z0-9_\-]/g, '');
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex, nofollow');
    return res.send(`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Signing you in…</title>
<style>
html,body{margin:0;padding:0;background:#0a0a14;color:#fff;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;min-height:100vh}
.wrap{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;padding:24px;text-align:center}
.card{max-width:420px;background:#121220;border:1px solid rgba(255,255,255,0.08);border-radius:16px;padding:32px}
p{margin:0 0 20px;font-size:15px;line-height:1.5;color:rgba(255,255,255,0.85)}
button{padding:14px 32px;background:linear-gradient(135deg,#D4007A,#E69138);color:#fff;border:0;border-radius:12px;font-weight:700;font-size:14px;cursor:pointer}
.spin{width:24px;height:24px;border:3px solid rgba(255,255,255,0.15);border-top-color:#E69138;border-radius:50%;animation:s 1s linear infinite;margin:0 auto 16px}
@keyframes s{to{transform:rotate(360deg)}}
</style></head>
<body><div class="wrap"><div class="card">
<div class="spin"></div>
<p>Signing you in to PNPtv!…</p>
<form id="f" method="POST" action="/api/webapp/auth/magic/verify">
<input type="hidden" name="token" value="${safeToken}">${returnToInput}
<noscript><p>JavaScript is disabled. Tap the button to continue.</p><button type="submit">Continue sign-in</button></noscript>
</form>
<script>document.getElementById('f').submit();</script>
</div></div></body></html>`);
  } catch (error) {
    logger.error('[magic-link] verify (GET) error', error);
    return fail('server_error');
  }
};

const magicLinkConfirm = async (req, res) => {
  const APP_URL = APP_ORIGIN();
  const fail = (code) => res.redirect(`${APP_URL}/login?magic_error=${code}`);
  try {
    const token = typeof req.body?.token === 'string' ? req.body.token
                : typeof req.query?.token === 'string' ? req.query.token
                : '';
    if (!token) return fail('missing');

    const redis = getRedis();
    const key = `${MAGIC_LINK_PREFIX}${token}`;
    const raw = await redis.getdel(key);
    if (!raw) return fail('expired');

    let payload;
    try { payload = JSON.parse(raw); } catch { return fail('invalid'); }
    if (!payload?.userId) return fail('invalid');

    const result = await query(
      `SELECT id, pnptv_id, telegram, username, first_name, last_name, subscription_status,
              tier, terms_accepted, photo_file_id, bio, language, role, email_verified,
              email, creator_status, content_disclaimer, x_user_id, x_id, twitter
       FROM users WHERE id = $1 AND is_deleted = false`,
      [payload.userId]
    );
    if (result.rows.length === 0) return fail('user_gone');
    const user = result.rows[0];

    query(
      `UPDATE users SET last_login_at = NOW(), last_login_method = 'magic_link', email_verified = true, updated_at = NOW() WHERE id = $1`,
      [user.id]
    ).catch(() => {});
    user.email_verified = true;

    const sessionData = buildSession(user, { last_login_method: 'magic_link' });
    await new Promise((resolve, reject) =>
      req.session.regenerate((err) => (err ? reject(err) : resolve()))
    );
    req.session.user = sessionData;
    await new Promise((resolve, reject) =>
      req.session.save((err) => (err ? reject(err) : resolve()))
    );

    // Claim any orphan checkout payments made before this login
    if (user.email) {
      const { claimPendingCheckoutPayments: claimForMagic } = require('../../../services/privyCheckoutService');
      claimForMagic(String(user.id), user.email)
        .catch(err => logger.error('[magic-link] claim failed', { userId: user.id, error: err.message }));
    }

    provisionAllServices(user);
    logger.info(`[magic-link] sign-in: user ${user.id}`);

    // Determine where to send the user after sign-in.
    // Priority: returnTo stored in token payload > return_to in POST body > default.
    const postBodyReturnTo = typeof req.body?.return_to === 'string' ? req.body.return_to : '';
    const confirmedReturnTo = payload.returnTo || sanitizeReturnTo(postBodyReturnTo);
    if (isExternalReturnTo(confirmedReturnTo)) {
      return res.redirect(confirmedReturnTo);
    }
    const relativeReturnTo = (confirmedReturnTo && confirmedReturnTo !== '/') ? confirmedReturnTo : '/';
    return res.redirect(`${APP_URL}/login?magic_verified=1&returnTo=${encodeURIComponent(relativeReturnTo)}`);
  } catch (error) {
    logger.error('[magic-link] confirm error', error);
    return fail('server_error');
  }
};

// ── Telegram → external browser handoff ──────────────────────────────────────
// Telegram's in-app webview blocks popups (Stripe onramp, OAuth windows) and
// has partitioned storage. Users who start there get a one-tap "Open in
// browser" button: the webview (already signed in via initData) mints a
// short-lived single-use token, Telegram.WebApp.openLink() opens the verify
// URL in Safari/Chrome, and that request turns the token into a fresh session
// so the user lands signed in instead of on the login page.

const BROWSER_HANDOFF_PREFIX = 'browser_handoff:';
// The webview pre-mints a token while the banner is visible (Telegram only
// honours openLink() inside the tap handler, so there's no time to await a
// fetch there) and refreshes it before expiry.
const BROWSER_HANDOFF_TTL = 600; // seconds

// Same-origin relative paths only — never let returnTo become an open redirect.
function sanitizeHandoffReturnTo(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return '/';
  if (raw.length > 512 || /[\r\n]/.test(raw)) return '/';
  return raw;
}

const browserHandoffStart = async (req, res) => {
  try {
    const userId = req.session?.user?.id;
    if (!userId) return res.status(401).json({ success: false, error: 'Not authenticated' });
    const returnTo = sanitizeHandoffReturnTo(req.body?.returnTo);
    const token = crypto.randomBytes(32).toString('base64url');
    await getRedis().set(
      `${BROWSER_HANDOFF_PREFIX}${token}`,
      JSON.stringify({ userId, returnTo }),
      'EX',
      BROWSER_HANDOFF_TTL
    );
    const url = `${APP_ORIGIN()}/api/webapp/auth/handoff?token=${encodeURIComponent(token)}`;
    return res.json({ success: true, url, expiresIn: BROWSER_HANDOFF_TTL });
  } catch (error) {
    logger.error('[browser-handoff] start error', error);
    return res.status(500).json({ success: false, error: 'Could not prepare browser handoff' });
  }
};

// GET renders an auto-submitting form (same reasoning as magicLinkVerify:
// link previewers must not be able to burn the token); POST consumes it.
const browserHandoffVerify = async (req, res) => {
  const APP_URL = APP_ORIGIN();
  const token = typeof req.query?.token === 'string' ? req.query.token.replace(/[^A-Za-z0-9_\-]/g, '') : '';
  if (!token) return res.redirect(`${APP_URL}/login`);
  // The page the user was on when they tapped (the token may predate it).
  const returnTo = sanitizeHandoffReturnTo(req.query?.returnTo)
    .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Referrer-Policy', 'no-referrer');
  return res.send(`<!doctype html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>PNPtv!</title>
<style>
html,body{margin:0;background:#0a0a14;color:#fff;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;min-height:100vh}
.wrap{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;padding:24px;text-align:center}
button{padding:14px 32px;background:linear-gradient(135deg,#D4007A,#E69138);color:#fff;border:0;border-radius:12px;font-weight:700;font-size:14px}
.spin{width:24px;height:24px;border:3px solid rgba(255,255,255,0.15);border-top-color:#E69138;border-radius:50%;animation:s 1s linear infinite;margin:0 auto 16px}
@keyframes s{to{transform:rotate(360deg)}}
</style></head>
<body><div class="wrap">
<div class="spin"></div>
<form id="f" method="POST" action="/api/webapp/auth/handoff">
<input type="hidden" name="token" value="${token}">
<input type="hidden" name="returnTo" value="${returnTo}">
<noscript><button type="submit">Continue / Continuar</button></noscript>
</form>
<script>document.getElementById('f').submit();</script>
</div></body></html>`);
};

const browserHandoffConfirm = async (req, res) => {
  const APP_URL = APP_ORIGIN();
  const fail = () => res.redirect(`${APP_URL}/login?handoff_error=expired`);
  try {
    const token = typeof req.body?.token === 'string' ? req.body.token : '';
    if (!token) return fail();
    const raw = await getRedis().getdel(`${BROWSER_HANDOFF_PREFIX}${token}`);
    if (!raw) return fail();

    let payload;
    try { payload = JSON.parse(raw); } catch { return fail(); }
    if (!payload?.userId) return fail();

    const result = await query(
      `SELECT id, pnptv_id, telegram, username, first_name, last_name, subscription_status,
              tier, terms_accepted, photo_file_id, bio, language, role, email_verified,
              email, creator_status, content_disclaimer, x_user_id, x_id, twitter
       FROM users WHERE id = $1 AND is_deleted = false`,
      [payload.userId]
    );
    if (result.rows.length === 0 || result.rows[0].role === 'banned') return fail();
    const user = result.rows[0];

    const sessionData = buildSession(user, { last_login_method: 'telegram_handoff' });
    await new Promise((resolve, reject) =>
      req.session.regenerate((err) => (err ? reject(err) : resolve()))
    );
    req.session.user = sessionData;
    await new Promise((resolve, reject) =>
      req.session.save((err) => (err ? reject(err) : resolve()))
    );

    provisionAllServices(user);
    logger.info(`[browser-handoff] sign-in: user ${user.id}`);
    const bodyReturnTo = sanitizeHandoffReturnTo(req.body?.returnTo);
    return res.redirect(`${APP_URL}${bodyReturnTo !== '/' ? bodyReturnTo : sanitizeHandoffReturnTo(payload.returnTo)}`);
  } catch (error) {
    logger.error('[browser-handoff] confirm error', error);
    return fail();
  }
};

// ── Passkey / WebAuthn inline ceremony ───────────────────────────────────────

const passkeyBegin = async (req, res) => {
  try {
    const redis = getRedis();
    // Discoverable / resident-key mode: empty allowCredentials so any passkey
    // stored on the device can respond. The authenticator returns a userHandle
    // (set to the PNPtv user ID at registration time) which we use to look up
    // the credential after verification.
    const options = await generateAuthenticationOptions({
      rpID: WEBAUTHN_RP_ID,
      userVerification: 'preferred',
      timeout: 300000,
    });

    // Two-slot state: local challenge for our own verification path, plus the
    // Authentik flow state so we can fall back for pre-migration passkeys.
    const stateToken = uuidv4();
    await redis.set(`passkey:login:${stateToken}`, options.challenge, 'EX', 300);

    // Also kick off the Authentik flow in parallel (non-blocking) so the
    // fallback path has a ready state if the credential isn't in our local table.
    AuthentikService.beginPasskeyFlow().then((ak) => {
      if (ak.success && ak.stateToken) {
        redis.set(`passkey:login:ak:${stateToken}`, ak.stateToken, 'EX', 300).catch(() => {});
      }
    }).catch(() => {});

    logger.info('[Passkey] passkeyBegin: challenge issued');
    // Alias `publicKey` mirrors `options` for the LandingPage client which
    // reads response.publicKey. Keep `options` for parity with the register
    // endpoint. Same object — do NOT clone.
    return res.json({ success: true, options, publicKey: options, stateToken });
  } catch (err) {
    logger.error('[Passkey] passkeyBegin unexpected error:', err);
    return res.status(503).json({ success: false, error: 'passkey_unavailable' });
  }
};

const passkeyFinish = async (req, res) => {
  try {
    const stateToken = typeof req.body?.stateToken === 'string' ? req.body.stateToken.trim() : '';
    const assertion = req.body?.assertion;

    if (!stateToken || !assertion || typeof assertion !== 'object') {
      return res.status(400).json({ authenticated: false, error: 'invalid_request' });
    }

    const redis = getRedis();
    const expectedChallenge = await redis.getdel(`passkey:login:${stateToken}`);

    // ── Local verification path (passkeys registered via PNPtv UI) ───────────
    if (expectedChallenge) {
      // Clean up the Authentik fallback state too (best-effort).
      redis.del(`passkey:login:ak:${stateToken}`).catch(() => {});

      // iOS Safari sends rawId as a base64url string in the JSON body. On very
      // old browsers it can arrive with `=` padding — normalize both sides.
      const normalizeCredId = (v) => String(v || '').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
      const rawIdCandidates = [assertion.rawId, assertion.id]
        .filter(Boolean)
        .map(normalizeCredId)
        .filter((v, i, a) => a.indexOf(v) === i);

      let credentialRow = null;
      if (rawIdCandidates.length) {
        const q = await query(
          'SELECT * FROM user_passkeys WHERE credential_id = ANY($1::text[]) LIMIT 1',
          [rawIdCandidates]
        );
        credentialRow = q.rows[0] || null;
      }

      // Secondary lookup via userHandle → all passkeys for that user. Guards
      // against future encoding drift; iOS in particular round-trips userHandle
      // reliably even when credential_id encoding differs across SW versions.
      if (!credentialRow && assertion.response?.userHandle) {
        try {
          const uh = Buffer.from(String(assertion.response.userHandle), 'base64url').toString('utf8');
          if (uh && rawIdCandidates.length) {
            const q2 = await query(
              'SELECT * FROM user_passkeys WHERE user_id = $1 AND credential_id = ANY($2::text[]) LIMIT 1',
              [uh, rawIdCandidates]
            );
            credentialRow = q2.rows[0] || null;
          }
        } catch { /* userHandle wasn't a stored user-id */ }
      }

      if (credentialRow) {
        let verification;
        try {
          verification = await verifyAuthenticationResponse({
            response: assertion,
            expectedChallenge,
            expectedOrigin: WEBAUTHN_ORIGIN,
            expectedRPID: WEBAUTHN_RP_ID,
            requireUserVerification: false,
            credential: {
              id: credentialRow.credential_id,
              publicKey: Buffer.from(credentialRow.public_key, 'base64url'),
              counter: Number(credentialRow.sign_count),
            },
          });
        } catch (verifyErr) {
          logger.warn('[Passkey] local verification failed:', verifyErr.message);
          return res.status(401).json({ authenticated: false, error: 'auth_failed' });
        }

        if (!verification.verified) {
          return res.status(401).json({ authenticated: false, error: 'auth_failed' });
        }

        // Update counter and last_used_at.
        query(
          `UPDATE user_passkeys SET sign_count = $1, last_used_at = NOW() WHERE id = $2`,
          [verification.authenticationInfo?.newCounter ?? credentialRow.sign_count, credentialRow.id]
        ).catch(() => {});

        const userRes = await query('SELECT * FROM users WHERE id = $1', [credentialRow.user_id]);
        const user = userRes.rows[0];
        if (!user) {
          return res.status(401).json({ authenticated: false, error: 'user_not_found' });
        }

        query(
          `UPDATE users SET last_login_at = NOW(), last_login_method = 'passkey', updated_at = NOW() WHERE id = $1`,
          [user.id]
        ).catch(() => {});

        const { mapRowToUser } = require('../../../models/userModel');
        const mappedUser = mapRowToUser(user);
        const sessionData = buildSession(mappedUser, { last_login_method: 'passkey' });
        await new Promise((resolve, reject) =>
          req.session.regenerate((err) => (err ? reject(err) : resolve()))
        );
        req.session.user = sessionData;
        await new Promise((resolve, reject) =>
          req.session.save((err) => (err ? reject(err) : resolve()))
        );

        provisionAllServices(mappedUser);
        logger.info(`[Passkey] local sign-in: user ${user.id}`);
        return res.json({ authenticated: true, user: { id: user.id, username: user.username, pnptvId: user.pnptv_id } });
      }

      // No local credential found — fall through to Authentik path below.
      logger.info('[Passkey] no local credential found for rawId, trying Authentik fallback', {
        rawIdSample: rawIdCandidates[0]?.slice(0, 12) || null,
        hasUserHandle: !!assertion.response?.userHandle,
      });
    }

    // ── Authentik fallback (passkeys registered before migration) ────────────
    const akStateToken = await redis.get(`passkey:login:ak:${stateToken}`).catch(() => null);
    if (!akStateToken) {
      return res.status(401).json({ authenticated: false, error: 'auth_failed' });
    }
    await redis.del(`passkey:login:ak:${stateToken}`).catch(() => {});

    const flowResult = await AuthentikService.finishPasskeyFlow(akStateToken, assertion);
    if (!flowResult.success) {
      logger.warn('[Passkey] Authentik finishPasskeyFlow failed:', flowResult.error);
      return res.status(401).json({ authenticated: false, error: flowResult.error || 'auth_failed' });
    }

    const { authentikUser } = flowResult;
    const { user, ipBanned: passkeyIpBanned } = await findOrLinkUser({
      email: authentikUser.email && !authentikUser.email.endsWith('@telegram.pnptv.app') && !authentikUser.email.endsWith('@x.pnptv.app')
        ? authentikUser.email.toLowerCase().trim()
        : undefined,
      username: authentikUser.username,
      firstName: authentikUser.name || authentikUser.username,
      ip: req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress,
    });

    if (passkeyIpBanned) {
      return res.status(403).json({ authenticated: false, error: 'account_banned' });
    }

    if (!user) {
      logger.error('[Passkey] passkeyFinish: findOrLinkUser returned null for', authentikUser.username);
      return res.status(401).json({ authenticated: false, error: 'user_not_found' });
    }

    query(
      `UPDATE users SET last_login_at = NOW(), last_login_method = 'passkey', updated_at = NOW() WHERE id = $1`,
      [user.id]
    ).catch(() => {});

    const sessionData = buildSession(user, { last_login_method: 'passkey' });
    await new Promise((resolve, reject) =>
      req.session.regenerate((err) => (err ? reject(err) : resolve()))
    );
    req.session.user = sessionData;
    await new Promise((resolve, reject) =>
      req.session.save((err) => (err ? reject(err) : resolve()))
    );

    provisionAllServices(user);
    logger.info(`[Passkey] Authentik sign-in: user ${user.id}`);
    return res.json({ authenticated: true, user: { id: user.id, username: user.username, pnptvId: user.pnptv_id } });
  } catch (err) {
    logger.error('[Passkey] passkeyFinish unexpected error:', err);
    return res.status(500).json({ authenticated: false, error: 'server_error' });
  }
};

// ── Passkey registration (authenticated user adding a new passkey) ─────────────

// iOS Safari <16 silently rejects residentKey='required' with NotAllowedError,
// leaving the user staring at a passkey prompt that never appears. Sniff the
// UA and downgrade to 'preferred' — still creates a discoverable credential on
// modern devices, but doesn't hard-fail on old ones.
function isOldIOSSafari(userAgent) {
  const ua = String(userAgent || '');
  if (!/iPad|iPhone|iPod/.test(ua)) return false;
  // Extract iOS major version from "OS 15_4_1 like Mac OS X" style UA strings.
  const m = ua.match(/OS (\d+)_/);
  if (!m) return true; // unknown iOS version — be conservative
  return parseInt(m[1], 10) < 16;
}

const WEBAUTHN_RP_ID = process.env.WEBAUTHN_RP_ID || 'pnptv.app';
// Accept both apex and www since Nginx serves the SPA on both hostnames.
// SimpleWebAuthn accepts a string or array of strings for expectedOrigin.
const WEBAUTHN_ORIGIN = process.env.WEBAUTHN_ORIGIN
  ? process.env.WEBAUTHN_ORIGIN.split(',').map((s) => s.trim())
  : ['https://pnptv.app', 'https://www.pnptv.app'];

const passkeyRegisterBegin = async (req, res) => {
  const sessionUser = req.session?.user;
  if (!sessionUser?.id) return res.status(401).json({ success: false, error: 'unauthenticated' });

  try {
    const redis = getRedis();
    const authentikPk = await AuthentikService._resolveAuthentikUserPk(sessionUser.pnptvId, sessionUser.username);

    // Collect existing credentials so the authenticator doesn't create a duplicate.
    let excludeCredentials = [];
    if (authentikPk) {
      const existing = await AuthentikService.listWebAuthnDevices(authentikPk);
      if (existing.success && existing.devices.length) {
        excludeCredentials = existing.devices
          .filter((d) => d.credential_id)
          .map((d) => ({ id: d.credential_id, type: 'public-key' }));
      }
    }

    const iosLegacy = isOldIOSSafari(req.headers['user-agent']);
    const options = await generateRegistrationOptions({
      rpName: 'PNPtv',
      rpID: WEBAUTHN_RP_ID,
      userName: sessionUser.username || sessionUser.displayName || String(sessionUser.id),
      userDisplayName: sessionUser.displayName || sessionUser.username || 'Member',
      userID: Buffer.from(String(sessionUser.id)),
      attestationType: 'none',
      authenticatorSelection: {
        // 'required' forces a discoverable/resident key so the platform can
        // offer the passkey during future passwordless login (no username hint).
        // iOS <16 rejects 'required' silently — downgrade there to 'preferred'.
        residentKey: iosLegacy ? 'preferred' : 'required',
        requireResidentKey: !iosLegacy,
        userVerification: 'preferred',
      },
      excludeCredentials,
      timeout: 300000,
    });

    const regKey = `passkey:reg:${sessionUser.id}`;
    await redis.set(regKey, options.challenge, 'EX', 300);

    logger.info('[Passkey] passkeyRegisterBegin: challenge issued for user', { userId: sessionUser.id });
    return res.json({ success: true, options });
  } catch (err) {
    logger.error('[Passkey] passkeyRegisterBegin error:', err);
    return res.status(500).json({ success: false, error: 'server_error' });
  }
};

const passkeyRegisterFinish = async (req, res) => {
  const sessionUser = req.session?.user;
  if (!sessionUser?.id) return res.status(401).json({ success: false, error: 'unauthenticated' });

  const credential = req.body?.credential;
  const deviceName = typeof req.body?.name === 'string' && req.body.name.trim()
    ? req.body.name.trim().slice(0, 60)
    : 'My Passkey';

  if (!credential || typeof credential !== 'object') {
    return res.status(400).json({ success: false, error: 'invalid_request' });
  }

  try {
    const redis = getRedis();
    const regKey = `passkey:reg:${sessionUser.id}`;
    const expectedChallenge = await redis.getdel(regKey);
    if (!expectedChallenge) {
      return res.status(400).json({ success: false, error: 'expired' });
    }

    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: credential,
        expectedChallenge,
        expectedOrigin: WEBAUTHN_ORIGIN,
        expectedRPID: WEBAUTHN_RP_ID,
        requireUserVerification: false,
      });
    } catch (verifyErr) {
      logger.warn('[Passkey] passkeyRegisterFinish: verification failed:', verifyErr.message);
      return res.status(400).json({ success: false, error: 'verification_failed', detail: verifyErr.message });
    }

    if (!verification.verified || !verification.registrationInfo) {
      return res.status(400).json({ success: false, error: 'verification_failed' });
    }

    // SimpleWebAuthn v13+: credential info moved to registrationInfo.credential.*.
    // credential.id is ALREADY a base64url string in v13; only wrap in Buffer if a
    // legacy Uint8Array shape came through (v12 fallback).
    const regInfo = verification.registrationInfo;
    const credentialID = regInfo.credential?.id ?? regInfo.credentialID;
    const credentialPublicKey = regInfo.credential?.publicKey ?? regInfo.credentialPublicKey;
    const { counter, aaguid } = regInfo;

    const credentialIdB64 = typeof credentialID === 'string'
      ? credentialID
      : Buffer.from(credentialID).toString('base64url');
    const publicKeyB64 = Buffer.from(credentialPublicKey).toString('base64url');

    const insertRes = await query(
      `INSERT INTO user_passkeys (user_id, name, credential_id, public_key, sign_count, aaguid, rp_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (credential_id) DO NOTHING
       RETURNING id`,
      [
        String(sessionUser.id),
        deviceName,
        credentialIdB64,
        publicKeyB64,
        counter ?? 0,
        aaguid && aaguid !== '00000000-0000-0000-0000-000000000000' ? aaguid : null,
        WEBAUTHN_RP_ID,
      ]
    );

    if (!insertRes.rows[0]) {
      return res.status(409).json({ success: false, error: 'credential_exists' });
    }

    logger.info('[Passkey] passkeyRegisterFinish: passkey registered for user', { userId: sessionUser.id });
    return res.json({ success: true, device: { pk: insertRes.rows[0].id, name: deviceName } });
  } catch (err) {
    logger.error('[Passkey] passkeyRegisterFinish unexpected error:', err);
    return res.status(500).json({ success: false, error: 'server_error' });
  }
};

const passkeyListDevices = async (req, res) => {
  const sessionUser = req.session?.user;
  if (!sessionUser?.id) return res.status(401).json({ success: false, error: 'unauthenticated' });

  try {
    const [localRes, authentikRes] = await Promise.allSettled([
      query(
        `SELECT id, name, aaguid, created_at, last_used_at FROM user_passkeys WHERE user_id = $1 ORDER BY created_at`,
        [String(sessionUser.id)]
      ),
      (async () => {
        const pk = await AuthentikService._resolveAuthentikUserPk(sessionUser.pnptvId, sessionUser.username);
        if (!pk) return [];
        const r = await AuthentikService.listWebAuthnDevices(pk);
        return r.success ? r.devices : [];
      })(),
    ]);

    const localDevices = (localRes.status === 'fulfilled' ? localRes.value.rows : []).map((d) => ({
      pk: `local:${d.id}`,
      name: d.name,
      createdAt: d.created_at,
      lastUsed: d.last_used_at,
      source: 'local',
    }));

    const akDevices = (authentikRes.status === 'fulfilled' ? authentikRes.value : []).map((d) => ({
      pk: d.pk,
      name: d.name,
      createdAt: d.created_on,
      lastUsed: null,
      source: 'authentik',
    }));

    return res.json({ success: true, devices: [...localDevices, ...akDevices] });
  } catch (err) {
    logger.error('[Passkey] passkeyListDevices error:', err);
    return res.json({ success: true, devices: [] });
  }
};

const passkeyDeleteDevice = async (req, res) => {
  const sessionUser = req.session?.user;
  if (!sessionUser?.id) return res.status(401).json({ success: false, error: 'unauthenticated' });

  const rawPk = String(req.params?.devicePk || '');
  if (!rawPk) return res.status(400).json({ success: false, error: 'invalid_device' });

  try {
    // Local device — pk format is "local:<id>"
    if (rawPk.startsWith('local:')) {
      const localId = parseInt(rawPk.slice(6), 10);
      if (!localId || isNaN(localId)) return res.status(400).json({ success: false, error: 'invalid_device' });
      const del = await query(
        `DELETE FROM user_passkeys WHERE id = $1 AND user_id = $2 RETURNING id`,
        [localId, String(sessionUser.id)]
      );
      if (!del.rows[0]) return res.status(404).json({ success: false, error: 'not_found' });
      return res.json({ success: true });
    }

    // Authentik device — pk is a numeric integer
    const devicePk = parseInt(rawPk, 10);
    if (!devicePk || isNaN(devicePk)) return res.status(400).json({ success: false, error: 'invalid_device' });

    const authentikPk = await AuthentikService._resolveAuthentikUserPk(sessionUser.pnptvId, sessionUser.username);
    if (!authentikPk) return res.status(422).json({ success: false, error: 'authentik_user_not_found' });

    const result = await AuthentikService.deleteWebAuthnDevice(devicePk, authentikPk);
    if (!result.success) {
      if (result.error === 'forbidden') return res.status(403).json({ success: false, error: 'forbidden' });
      if (result.error === 'not_found') return res.status(404).json({ success: false, error: 'not_found' });
      return res.status(500).json({ success: false, error: result.error });
    }
    return res.json({ success: true });
  } catch (err) {
    logger.error('[Passkey] passkeyDeleteDevice error:', err);
    return res.status(500).json({ success: false, error: 'server_error' });
  }
};

// ── Controllers ───────────────────────────────────────────────────────────────

/**
 * GET /api/webapp/auth/telegram/start
 * Redirects user to Telegram OAuth page (button-based flow, no widget JS dependency).
 */
const telegramStart = async (req, res) => {
  try {
    const botId = process.env.TELEGRAM_BOT_ID || (process.env.BOT_TOKEN || '').split(':')[0];
    if (!botId) {
      logger.error('Telegram OAuth start error: BOT_TOKEN/TELEGRAM_BOT_ID missing');
      return res.status(500).json({ error: 'Telegram login is not configured.' });
    }

    const configuredOrigin = normalizeOrigin(process.env.WEBAPP_ORIGIN || process.env.BOT_WEBHOOK_DOMAIN);
    const requestOrigin = normalizeOrigin(`${req.protocol}://${req.get('host')}`);
    const origin = configuredOrigin || requestOrigin;

    // Store redirect_to in session so callback can use it after Telegram auth
    if (req.query.redirect_to) {
      req.session.authRedirectTo = req.query.redirect_to;
      await new Promise((resolve, reject) =>
        req.session.save(err => (err ? reject(err) : resolve()))
      );
    }
    const callbackUrl = `${origin}/api/webapp/auth/telegram/callback`;

    const params = new URLSearchParams({
      bot_id: botId,
      origin,
      request_access: 'write',
      return_to: callbackUrl,
    });

    return res.redirect(`https://oauth.telegram.org/auth?${params.toString()}`);
  } catch (error) {
    logger.error('Telegram OAuth start error:', error);
    return res.status(500).json({ error: 'Failed to start Telegram authentication' });
  }
};

/**
 * GET /api/webapp/auth/telegram/callback
 * Redirect-based Telegram OAuth (button-based flow).
 * Telegram sends user data as query params after user authenticates.
 */
const telegramCallback = async (req, res) => {
  try {
    const telegramUser = req.query;

    logger.info('=== TELEGRAM CALLBACK RECEIVED ===', {
      hasId: !!telegramUser.id,
      hasHash: !!telegramUser.hash,
      id: telegramUser.id,
      username: telegramUser.username,
      firstName: telegramUser.first_name,
      hasPhotoUrl: !!telegramUser.photo_url,
      authDate: telegramUser.auth_date,
    });

    if (!telegramUser.id || !telegramUser.hash) {
      logger.warn('Missing id or hash in Telegram callback', {
        hasId: !!telegramUser.id,
        hasHash: !!telegramUser.hash,
      });
      return redirectToCanonicalAuthError(res);
    }

    const isValid = verifyTelegramAuth(telegramUser);

    // DEVELOPMENT ONLY: Allow bypassing hash verification if explicitly enabled
    const skipHashVerification = process.env.SKIP_TELEGRAM_HASH_VERIFICATION === 'true' && process.env.NODE_ENV !== 'production';

    if (!isValid && !skipHashVerification) {
      logger.warn('Hash verification failed for Telegram user', {
        userId: telegramUser.id,
        hint: 'CRITICAL: Domain must be set in BotFather: /setdomain pnptv.app',
        hashVerificationRequired: !skipHashVerification,
      });
      return redirectToCanonicalAuthError(res);
    }

    if (skipHashVerification && !isValid) {
      logger.warn('⚠️  DEVELOPMENT: Hash verification bypassed', { userId: telegramUser.id });
    }

    const telegramId = String(telegramUser.id);

    if (telegramId === '8599671840') {
      logger.warn('[auth] Blocked Telegram widget callback login for compromised account 8599671840 (owner-requested lockout)');
      return redirectToCanonicalAuthError(res);
    }

    const { user, isNew, ipBanned: callbackIpBanned } = await findOrLinkUser({
      telegramId,
      firstName: telegramUser.first_name,
      lastName: telegramUser.last_name,
      username: telegramUser.username,
      photoFileId: telegramUser.photo_url || null,
      ip: req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress,
    });

    if (callbackIpBanned) {
      return redirectToCanonicalAuthError(res);
    }

    if (isNew) {
      logger.info(`Created new user via Telegram callback: ${user.id} (@${user.username})`);
    } else {
      logger.info(`Existing user login via Telegram callback: ${user.id} (@${user.username})`);
    }

    query(`UPDATE users SET last_login_at = NOW(), last_login_method = 'deep_link', updated_at = NOW() WHERE id = $1`, [user.id]).catch(() => {});
    const callbackSessionData = buildSession(user, { photoUrl: telegramUser.photo_url || user.photo_file_id, last_login_method: 'deep_link' });
    await new Promise((resolve, reject) =>
      req.session.regenerate(err => (err ? reject(err) : resolve()))
    );
    req.session.user = callbackSessionData;
    await new Promise((resolve, reject) =>
      req.session.save(err => (err ? reject(err) : resolve()))
    );

    provisionAllServices(user);
    logger.info(`Web Telegram callback login: user ${user.id}`);

    // Redirect to the original app if redirect_to was stored in session (e.g. pnptv.app)
    // Use an explicit allowlist of trusted hostnames to prevent open redirect.
    const ALLOWED_REDIRECT_HOSTS = ['app.pnptv.app', 'pnptv.app', 'www.pnptv.app'];
    const redirectTo = req.session.authRedirectTo;
    delete req.session.authRedirectTo;
    if (redirectTo) {
      // Extract just the hostname portion (before any path or query string)
      const redirectHost = redirectTo.split('/')[0].split('?')[0].split('#')[0];
      if (ALLOWED_REDIRECT_HOSTS.includes(redirectHost)) {
        return res.redirect(`https://${redirectTo}`);
      }
      logger.warn('[Auth] Blocked disallowed redirect_to host', { redirectHost, redirectTo });
    }
    return redirectToCanonicalApp(res);
  } catch (error) {
    logger.error('Telegram callback error:', error);
    return redirectToCanonicalAuthError(res);
  }
};

/**
 * POST /api/webapp/auth/telegram
 * Authenticate via Telegram Login Widget — auto-creates account if needed.
 */
const telegramLogin = async (req, res) => {
  try {
    const telegramUser = req.body.telegramUser || req.body;
    if (!telegramUser || !telegramUser.id) {
      return res.status(400).json({ error: 'Invalid Telegram user data' });
    }

    const skipHashVerification = process.env.SKIP_TELEGRAM_HASH_VERIFICATION === 'true'
      && process.env.NODE_ENV !== 'production';

    if (!telegramUser.hash && !skipHashVerification) {
      logger.warn('Missing Telegram auth hash', { userId: telegramUser.id });
      return res.status(400).json({ error: 'Invalid Telegram auth data' });
    }

    if (telegramUser.hash) {
      const isValid = verifyTelegramAuth(telegramUser);
      if (!isValid && !skipHashVerification) {
        logger.warn('Invalid Telegram auth hash', { userId: telegramUser.id });
        return res.status(401).json({ error: 'Invalid authentication data' });
      }
      if (skipHashVerification && !isValid) {
        logger.warn('DEVELOPMENT: Telegram hash verification bypassed', { userId: telegramUser.id });
      }
    } else if (skipHashVerification) {
      logger.warn('DEVELOPMENT: Telegram login without hash allowed', { userId: telegramUser.id });
    }

    const telegramId = String(telegramUser.id);

    const { user, isNew, ipBanned: widgetIpBanned } = await findOrLinkUser({
      telegramId,
      firstName: telegramUser.first_name,
      lastName: telegramUser.last_name,
      username: telegramUser.username,
      photoFileId: telegramUser.photo_url || null,
      ip: req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress,
    });

    if (widgetIpBanned) {
      return redirectToCanonicalAuthError(res);
    }

    if (isNew) {
      logger.info(`Created new user via Telegram widget login: ${user.id} (@${user.username})`);
      // Fire-and-forget: notify #marketing-telegram of the new signup
      try {
        const slackOps = require('../../../services/slackOpsService');
        slackOps.notifyNewTelegramUser({
          userId: user.id,
          username: user.username,
          firstName: user.first_name,
          telegramId: telegramId,
          source: 'telegram-widget',
        }).catch(() => {});
      } catch (_) { /* non-fatal */ }
    }

    query(`UPDATE users SET last_login_at = NOW(), last_login_method = 'telegram', updated_at = NOW() WHERE id = $1`, [user.id]).catch(() => {});
    const telegramLoginSessionData = buildSession(user, { photoUrl: telegramUser.photo_url || user.photo_file_id, last_login_method: 'telegram' });
    await new Promise((resolve, reject) =>
      req.session.regenerate(err => (err ? reject(err) : resolve()))
    );
    req.session.user = telegramLoginSessionData;
    await new Promise((resolve, reject) =>
      req.session.save(err => (err ? reject(err) : resolve()))
    );

    provisionAllServices(user);
    logger.info(`Web app Telegram login: user ${user.id} (${user.username})`);
    return res.json({
      authenticated: true,
      registered: true,
      isNew,
      pnptvId: user.pnptv_id,
      termsAccepted: user.terms_accepted,
      user: {
        id: user.id,
        pnptvId: user.pnptv_id,
        username: user.username,
        firstName: user.first_name,
        lastName: user.last_name,
        photoUrl: telegramUser.photo_url || user.photo_file_id,
        subscriptionStatus: user.subscription_status,
      },
    });
  } catch (error) {
    logger.error('Web app Telegram login error:', error);
    return res.status(500).json({ error: 'Authentication failed' });
  }
};

/**
 * POST /api/webapp/auth/register
 * Register with email + password.
 * Sends verification email and returns requiresVerification: true
 */
const emailRegister = async (req, res) => {
  try {
    const { email, password, firstName, lastName } = req.body;

    if (!email || !password || !firstName) {
      return res.status(400).json({ error: 'Email, password and first name are required' });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }
    const emailLower = email.toLowerCase().trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailLower)) {
      return res.status(400).json({ error: 'Invalid email address' });
    }

    // Check if email already exists
    const existing = await query('SELECT id FROM users WHERE email = $1', [emailLower]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'An account with this email already exists. Please log in.' });
    }

    const regIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress;
    if (regIp) {
      const regIpBan = await PlatformBanService.isIpBanned(regIp);
      if (regIpBan) {
        logger.warn('[emailRegister] IP-banned address attempted registration', { ip: regIp });
        return res.status(403).json({ error: 'Registration blocked. Contact legal@pnptv.app if you believe this is an error.' });
      }
    }

    const passwordHash = await hashPassword(password);
    const user = await createWebUser({
      firstName: firstName.trim(),
      lastName: lastName ? lastName.trim() : null,
      email: emailLower,
      passwordHash,
    });

    // Create email verification table if not exists
    await query(`
      CREATE TABLE IF NOT EXISTS email_verification_tokens (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMP NOT NULL,
        used BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Generate verification token
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours
    await query(
      'INSERT INTO email_verification_tokens (user_id, token, expires_at) VALUES ($1, $2, $3)',
      [user.id, token, expiresAt.toISOString()]
    );

    // Send verification email
    const verifyUrl = `${process.env.WEBAPP_URL || 'https://pnptv.app'}/verify-email.html?token=${token}`;
    await emailService.send({
      to: emailLower,
      subject: 'PNPtv – Verifica tu correo electrónico',
      html: `
        <p>Hola ${user.first_name || 'usuario'},</p>
        <p>¡Bienvenido a PNPtv! Para completar tu registro, verifica tu correo electrónico.</p>
        <p><a href="${verifyUrl}" style="background:#FF00CC;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;display:inline-block;margin:16px 0;">Verificar correo</a></p>
        <p>Este enlace expira en 24 horas. Si no realizaste este registro, ignora este correo.</p>
      `,
    });

    logger.info(`New user registered via email: ${user.id} (${emailLower}), verification email sent`);

    return res.json({
      authenticated: false,
      requiresVerification: true,
      message: 'Account created. Check your email to verify.',
      user: {
        id: user.id,
        email: emailLower,
      },
    });
  } catch (error) {
    logger.error('Email register error:', error);
    return res.status(500).json({ error: 'Registration failed. Please try again.' });
  }
};

/**
 * POST /api/webapp/auth/login
 * Login with email + password.
 */
const emailLogin = async (req, res) => {
  try {
    const { email, password, rememberMe } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const emailLower = email.toLowerCase().trim();
    const result = await query(
      `SELECT id, pnptv_id, telegram, username, first_name, last_name, subscription_status,
              tier, terms_accepted, photo_file_id, bio, language, role, email_verified,
              password_hash, email, creator_status, content_disclaimer,
              x_user_id, x_id, twitter
       FROM users WHERE email = $1 AND is_deleted = false`,
      [emailLower]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Incorrect email or password.' });
    }

    const user = result.rows[0];
    if (!user.password_hash) {
      if (user.pnptv_id) {
        return res.status(401).json({ error: 'pnptv_id_login', message: 'This account uses PNPtv ID to sign in. Click "Sign in with PNPtv ID" instead.' });
      }
      return res.status(401).json({ error: 'This account uses Telegram or X to sign in. Please use those options.' });
    }

    const valid = await verifyPassword(password, user.password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'Incorrect email or password.' });
    }

    // Check if email is verified
    logger.info(`Email login check: user=${user.id}, email_verified=${user.email_verified}, type=${typeof user.email_verified}, truthy=${!!user.email_verified}`);
    if (!user.email_verified) {
      return res.status(403).json({
        error: 'email_not_verified',
        message: 'Por favor verifica tu email antes de iniciar sesión.'
      });
    }

    query(`UPDATE users SET last_login_at = NOW(), last_login_method = 'email', updated_at = NOW() WHERE id = $1`, [user.id]).catch(() => {});
    const emailLoginSessionData = buildSession(user, { last_login_method: 'email' });
    const rememberMeFlag = rememberMe === true || rememberMe === 'true';
    await new Promise((resolve, reject) =>
      req.session.regenerate(err => (err ? reject(err) : resolve()))
    );
    req.session.user = emailLoginSessionData;
    setSessionCookieDuration(req.session, rememberMeFlag);
    await new Promise((resolve, reject) =>
      req.session.save(err => (err ? reject(err) : resolve()))
    );
    provisionAllServices(user);
    logger.info(`Web app email login: user ${user.id} (${emailLower})`);

    return res.json({
      authenticated: true,
      pnptvId: user.pnptv_id,
      user: {
        id: user.id,
        pnptvId: user.pnptv_id,
        username: user.username,
        firstName: user.first_name,
        lastName: user.last_name,
        email: user.email,
        subscriptionStatus: user.subscription_status,
        role: user.role || 'user',
      },
    });
  } catch (error) {
    logger.error('Email login error:', error);
    return res.status(500).json({ error: 'Login failed. Please try again.' });
  }
};

/**
 * POST /api/webapp/auth/oidc/token-exchange
 * Exchange an Authentik OIDC access_token for a PNPtv backend session.
 */
const oidcTokenExchange = async (req, res) => {
  try {
    const { access_token } = req.body;
    if (!access_token) {
      return res.status(400).json({ error: 'access_token is required' });
    }

    // 1. Validate token against Authentik userinfo endpoint
    const AUTHENTIK_URL = process.env.AUTHENTIK_URL || process.env.VITE_AUTHENTIK_URL || 'https://auth.pnptv.app';
    let profile;
    try {
      const userinfoRes = await axios.get(`${AUTHENTIK_URL}/application/o/userinfo/`, {
        headers: { 'Authorization': `Bearer ${access_token}` },
        timeout: 8000,
      });
      profile = userinfoRes.data;
    } catch (err) {
      if (err.response?.status === 401) {
        return res.status(401).json({ error: 'Invalid or expired token' });
      }
      throw err;
    }

    if (!profile.sub) {
      return res.status(401).json({ error: 'Invalid token: missing sub claim' });
    }

    // 2. Find user by pnptv_id (Authentik UUID) or by email
    let userResult = await query(
      `SELECT * FROM users WHERE pnptv_id = $1 AND is_deleted = false`,
      [profile.sub]
    );

    let user;
    if (userResult.rows.length > 0) {
      user = userResult.rows[0];
    } else if (profile.email) {
      userResult = await query(
        `SELECT * FROM users WHERE email = $1 AND is_deleted = false`,
        [profile.email.toLowerCase()]
      );
      if (userResult.rows.length > 0) {
        user = userResult.rows[0];
        // Link or heal pnptv_id: update if not set OR if stored value is not a valid UUID
        // (legacy accounts had SHA-256 hashes stored instead of the real Authentik UUID)
        const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        if (!user.pnptv_id || !UUID_RE.test(user.pnptv_id)) {
          await query(
            'UPDATE users SET pnptv_id = $1 WHERE id = $2 AND NOT EXISTS (SELECT 1 FROM users WHERE pnptv_id = $1 AND id != $2)',
            [profile.sub, user.id]
          ).catch(() => {});
          user.pnptv_id = profile.sub;
        }
      }
    }

    if (!user) {
      // 3. Create new user from Authentik profile — check IP ban first
      const oidcIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress;
      if (oidcIp) {
        const oidcIpBan = await PlatformBanService.isIpBanned(oidcIp);
        if (oidcIpBan) {
          logger.warn('[OIDC] IP-banned address attempted registration', { ip: oidcIp });
          return res.status(403).json({ error: 'Registration blocked. Contact legal@pnptv.app if you believe this is an error.' });
        }
      }
      user = await createWebUser({
        firstName: profile.given_name || profile.name || profile.preferred_username || 'Member',
        lastName: profile.family_name || null,
        email: profile.email || null,
        username: profile.preferred_username || null,
      });
      await query(
        'UPDATE users SET pnptv_id = $1, email_verified = true WHERE id = $2',
        [profile.sub, user.id]
      );
      user.pnptv_id = profile.sub;
      user.email_verified = true;
      logger.info(`Created new user via Authentik OIDC: ${user.id} (sub: ${profile.sub})`);
    }

    // 4. Check bans
    if (user.tier === 'banned') {
      return res.status(403).json({ error: 'Account suspended' });
    }

    // 5. Update login metadata (fire-and-forget)
    query(
      `UPDATE users SET last_login_at = NOW(), last_login_method = 'oidc', updated_at = NOW() WHERE id = $1`,
      [user.id]
    ).catch(() => {});

    // 6. Check Authentik Admins group to determine effective role
    let effectiveRole = user.role || 'user';
    try {
      const AuthentikService = require('../../../services/authentikService');
      const isAuthentikAdmin = await AuthentikService.isUserInAdminsGroup(profile.sub);
      if (isAuthentikAdmin && effectiveRole !== 'superadmin') {
        effectiveRole = 'admin';
        // Sync DB role if Authentik says admin but DB doesn't
        if (user.role !== 'admin' && user.role !== 'superadmin') {
          query('UPDATE users SET role = $1, updated_at = NOW() WHERE id = $2', ['admin', user.id]).catch(() => {});
        }
      }
    } catch (err) {
      logger.warn('Authentik admin group check failed, falling back to DB role', { error: err.message });
    }

    // 7. Build session
    const sessionData = buildSession(user, { last_login_method: 'oidc' });
    sessionData.role = effectiveRole;

    await new Promise((resolve, reject) =>
      req.session.regenerate(err => (err ? reject(err) : resolve()))
    );
    req.session.user = sessionData;
    await new Promise((resolve, reject) =>
      req.session.save(err => (err ? reject(err) : resolve()))
    );

    // 8. Provision all services (Matrix, default follows) — fire-and-forget
    provisionAllServices(user);

    // Claim any orphan checkout payments made before this login
    if (user.email) {
      const { claimPendingCheckoutPayments: claimForOidc } = require('../../../services/privyCheckoutService');
      claimForOidc(String(user.id), user.email)
        .catch(err => logger.error('[oidc] claim failed', { userId: user.id, error: err.message }));
    }

    // 9. Sync Authentik groups based on PNPtv role/tier — fire-and-forget
    try {
      const AuthentikService = require('../../../services/authentikService');
      AuthentikService.syncUserGroups(profile.sub, {
        role: effectiveRole,
        tier: user.tier,
        creatorStatus: user.creator_status,
      }).catch(() => {});
    } catch {}

    logger.info(`OIDC token exchange successful: user ${user.id} (sub: ${profile.sub}, role: ${effectiveRole})`);

    return res.json({
      authenticated: true,
      pnptvId: user.pnptv_id,
      user: {
        id: user.id,
        pnptv_id: user.pnptv_id,
        pnptvId: user.pnptv_id,
        username: user.username,
        first_name: user.first_name,
        last_name: user.last_name,
        display_name: user.first_name || user.username || 'Member',
        email: user.email,
        subscription_type: user.subscription_status,
        subscription_status: user.subscription_status,
        tier: user.tier || 'free',
        role: effectiveRole,
        terms_accepted: user.terms_accepted,
        age_verified: user.age_verified,
        photo_url: user.photo_file_id,
        language: user.language || 'en',
        creator_status: user.creator_status,
        creator_type: user.creator_type,
        last_login_method: 'oidc',
      },
      success: true,
    });
  } catch (error) {
    logger.error('OIDC token exchange error:', error.message);
    return res.status(500).json({ error: 'Authentication failed' });
  }
};

/**
 * GET /api/webapp/auth/verify-email
 * Verify email using token from link.
 */
const verifyEmail = async (req, res) => {
  try {
    const { token } = req.query;
    if (!token) {
      return res.status(400).json({ error: 'Token is required' });
    }

    // First check: is the token in the DB at all (regardless of used status)?
    const tokenExists = await query(
      `SELECT t.id, t.user_id, t.expires_at, t.used, u.email, u.email_verified
       FROM email_verification_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.token = $1`,
      [token]
    );

    if (tokenExists.rows.length === 0) {
      logger.warn(`Email verification: token not found in DB: ${token.substring(0, 16)}...`);
      return res.status(400).json({ error: 'Invalid or expired verification link.', code: 'TOKEN_NOT_FOUND' });
    }

    const tokenRow = tokenExists.rows[0];

    // If user is already verified, skip token checks and auto-login
    if (tokenRow.email_verified) {
      logger.info(`Email verification: user ${tokenRow.user_id} already verified, creating session`);

      const userResult = await query(
        `SELECT id, pnptv_id, telegram, username, first_name, last_name, subscription_status,
                terms_accepted, photo_file_id, bio, language, role, email
         FROM users WHERE id = $1`,
        [tokenRow.user_id]
      );

      if (userResult.rows.length > 0) {
        const u = userResult.rows[0];
        const alreadyVerifiedSessionData = buildSession(u);
        await new Promise((resolve, reject) =>
          req.session.regenerate(err => (err ? reject(err) : resolve()))
        );
        req.session.user = alreadyVerifiedSessionData;
        await new Promise((resolve, reject) =>
          req.session.save(err => (err ? reject(err) : resolve()))
        );
        provisionAllServices(u);
      }

      return res.json({ authenticated: true, success: true, alreadyVerified: true });
    }

    // If token was already used but email is NOT verified (shouldn't happen, but handle it)
    if (tokenRow.used) {
      logger.warn(`Email verification: token already used for user ${tokenRow.user_id}, email=${tokenRow.email}`);
      return res.status(400).json({
        error: 'This verification link has already been used. Please request a new one.',
        code: 'TOKEN_USED',
        email: tokenRow.email,
      });
    }

    // Check expiration
    const expiresAt = new Date(tokenRow.expires_at);
    const now = new Date();

    logger.info(`Email verification attempt: token=${token.substring(0, 16)}..., user=${tokenRow.user_id}, expires_at=${expiresAt.toISOString()}, now=${now.toISOString()}, diff_ms=${now.getTime() - expiresAt.getTime()}`);

    if (now > expiresAt) {
      logger.warn(`Email verification: token expired for user ${tokenRow.user_id}, expired ${Math.round((now - expiresAt) / 60000)} min ago`);
      return res.status(400).json({
        error: 'Verification link has expired. Please request a new one.',
        code: 'TOKEN_EXPIRED',
        email: tokenRow.email,
      });
    }

    // Lookup full user data for session
    const result = await query(
      `SELECT id, pnptv_id, telegram, username, first_name, last_name, subscription_status,
              terms_accepted, photo_file_id, bio, language, role, email
       FROM users WHERE id = $1`,
      [tokenRow.user_id]
    );

    if (result.rows.length === 0) {
      logger.error(`Email verification: user ${tokenRow.user_id} not found after token lookup`);
      return res.status(400).json({ error: 'User account not found.', code: 'USER_NOT_FOUND' });
    }

    const row = result.rows[0];

    // Mark token as used and set email_verified to true
    await query('UPDATE email_verification_tokens SET used = TRUE WHERE id = $1', [tokenRow.id]);
    await query('UPDATE users SET email_verified = TRUE, updated_at = NOW() WHERE id = $1', [tokenRow.user_id]);

    // Create session
    const verifyEmailSessionData = buildSession(row);
    await new Promise((resolve, reject) =>
      req.session.regenerate(err => (err ? reject(err) : resolve()))
    );
    req.session.user = verifyEmailSessionData;
    await new Promise((resolve, reject) =>
      req.session.save(err => (err ? reject(err) : resolve()))
    );

    provisionAllServices(row);
    logger.info(`Email verified successfully for user ${tokenRow.user_id} (${row.email})`);
    return res.json({ authenticated: true, success: true });
  } catch (error) {
    logger.error('Email verify error:', error);
    return res.status(500).json({ error: 'Failed to verify email' });
  }
};

/**
 * POST /api/webapp/auth/resend-verification
 * Resend verification email for unverified account.
 */
const resendVerification = async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }

    const emailLower = email.toLowerCase().trim();
    const result = await query(
      'SELECT id, first_name, email_verified FROM users WHERE email = $1',
      [emailLower]
    );

    // Always return 200 to avoid email enumeration
    if (result.rows.length === 0) {
      return res.json({ success: true, message: 'If this email exists, verification email was sent.' });
    }

    const user = result.rows[0];

    // If already verified, just return success
    if (user.email_verified) {
      return res.json({ success: true, message: 'Email already verified. You can now log in.' });
    }

    // Ensure table exists
    await query(`
      CREATE TABLE IF NOT EXISTS email_verification_tokens (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMP NOT NULL,
        used BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Invalidate old tokens for this user
    await query('UPDATE email_verification_tokens SET used = TRUE WHERE user_id = $1 AND used = FALSE', [user.id]);

    // Generate new verification token
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours
    await query(
      'INSERT INTO email_verification_tokens (user_id, token, expires_at) VALUES ($1, $2, $3)',
      [user.id, token, expiresAt.toISOString()]
    );

    // Send verification email
    const verifyUrl = `${process.env.WEBAPP_URL || 'https://pnptv.app'}/verify-email.html?token=${token}`;
    await emailService.send({
      to: emailLower,
      subject: 'PNPtv – Verifica tu correo electrónico',
      html: `
        <p>Hola ${user.first_name || 'usuario'},</p>
        <p>Para verificar tu correo electrónico en PNPtv, haz clic en el enlace de abajo.</p>
        <p><a href="${verifyUrl}" style="background:#FF00CC;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;display:inline-block;margin:16px 0;">Verificar correo</a></p>
        <p>Este enlace expira en 24 horas. Si no solicitaste esto, ignora este correo.</p>
      `,
    });

    logger.info(`Verification email resent to ${emailLower}`);
    return res.json({ success: true, message: 'Verification email sent.' });
  } catch (error) {
    logger.error('Resend verification error:', error);
    return res.status(500).json({ error: 'Failed to send verification email' });
  }
};

/**
 * GET /api/webapp/auth/x/start
 */
const xLoginStart = async (req, res) => {
  try {
    // Prefer dedicated webapp X app credentials, fall back to main Twitter app.
    const hasWebappConfig = Boolean(process.env.WEBAPP_X_CLIENT_ID && process.env.WEBAPP_X_REDIRECT_URI);
    const clientId = hasWebappConfig ? process.env.WEBAPP_X_CLIENT_ID : process.env.TWITTER_CLIENT_ID;
    const redirectUri = hasWebappConfig ? process.env.WEBAPP_X_REDIRECT_URI : process.env.TWITTER_REDIRECT_URI;

    if (!clientId || !redirectUri) {
      return res.status(500).json({ error: 'X login not configured on this server' });
    }

    const state = crypto.randomBytes(16).toString('hex');
    const codeVerifier = b64url(crypto.randomBytes(32));
    const codeChallenge = b64url(crypto.createHash('sha256').update(codeVerifier).digest());

    req.session.xOAuth = {
      state,
      codeVerifier,
      clientId,
      redirectUri,
      clientMode: hasWebappConfig ? 'webapp' : 'twitter',
    };
    req.session.xWebLogin = true;
    if (req.query.settings_link === '1') req.session.xOAuthSettingsLink = true;
    await new Promise((resolve, reject) =>
      req.session.save(err => (err ? reject(err) : resolve()))
    );

    const params = new URLSearchParams({
      response_type: 'code',
      response_mode: 'query',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: 'users.read tweet.read tweet.write offline.access media.write',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    // Support both: JSON response (fetch) and direct redirect (navigation)
    if (req.query.redirect === 'true') {
      return res.redirect(`https://twitter.com/i/oauth2/authorize?${params}`);
    }
    return res.json({ success: true, url: `https://twitter.com/i/oauth2/authorize?${params}` });
  } catch (error) {
    logger.error('X OAuth start error:', error);
    return res.status(500).json({ error: 'Failed to start X authentication' });
  }
};

/**
 * GET /api/webapp/auth/x/callback
 * Auto-creates user on first X login.
 */
const xLoginCallback = async (req, res) => {
  try {
    const { code, state, error: xError } = req.query;

    logger.info('=== X OAUTH CALLBACK ===', {
      hasCode: !!code,
      hasState: !!state,
      hasError: !!xError,
      errorMsg: xError || null,
      sessionId: req.sessionID,
      hasXOAuth: !!req.session?.xOAuth,
      storedState: req.session?.xOAuth?.state?.substring(0, 10) || 'none',
      receivedState: state?.substring(0, 10) || 'none',
    });

    if (xError || !code || !state) {
      return redirectToCanonicalAuthError(res);
    }

    const stored = req.session.xOAuth;
    let stateOk = false;
    if (stored && typeof stored.state === 'string' && typeof state === 'string' && stored.state.length === state.length) {
      try {
        stateOk = crypto.timingSafeEqual(Buffer.from(stored.state), Buffer.from(state));
      } catch { stateOk = false; }
    }
    if (!stateOk) {
      logger.warn('X OAuth state mismatch or session expired');
      return redirectToCanonicalAuthError(res);
    }

    const { codeVerifier } = stored;
    delete req.session.xOAuth;

    const clientId = stored.clientId || process.env.WEBAPP_X_CLIENT_ID || process.env.TWITTER_CLIENT_ID;
    const redirectUri = stored.redirectUri || process.env.WEBAPP_X_REDIRECT_URI || process.env.TWITTER_REDIRECT_URI;
    const clientSecret = stored.clientMode === 'webapp'
      ? (process.env.WEBAPP_X_CLIENT_SECRET || process.env.TWITTER_CLIENT_SECRET)
      : (process.env.TWITTER_CLIENT_SECRET || process.env.WEBAPP_X_CLIENT_SECRET);

    // Exchange code for access token.
    // Try multiple auth modes because X apps may be configured as public or confidential.
    const buildTokenBody = (mode) => {
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
        client_id: clientId,
      });

      if (mode === 'client_secret_post') {
        body.set('client_secret', clientSecret);
      }

      return body;
    };

    const toFormEncoded = (value) => encodeURIComponent(String(value));

    const exchangeToken = async (mode, tokenEndpoint) => {
      const config = {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
      };
      if (mode === 'basic') {
        config.auth = { username: clientId, password: clientSecret };
      }
      if (mode === 'basic_encoded') {
        // X OAuth expects URL-encoded client_id in Basic auth when it contains ':' segments.
        // Keep client_secret raw to match provider parsing expectations.
        const encodedId = toFormEncoded(clientId);
        const basicValue = Buffer.from(`${encodedId}:${String(clientSecret)}`).toString('base64');
        config.headers.Authorization = `Basic ${basicValue}`;
      }
      return axios.post(tokenEndpoint, buildTokenBody(mode).toString(), config);
    };

    const modes = clientSecret
      ? ['basic_encoded', 'client_secret_post', 'basic', 'public']
      : ['public'];
    const tokenEndpoints = [
      'https://api.twitter.com/2/oauth2/token',
      'https://api.x.com/2/oauth2/token',
    ];
    let tokenRes = null;
    let lastTokenError = null;

    for (const tokenEndpoint of tokenEndpoints) {
      for (const mode of modes) {
        try {
          tokenRes = await exchangeToken(mode, tokenEndpoint);
          break;
        } catch (tokenErr) {
          lastTokenError = tokenErr;
          const status = tokenErr.response?.status;
          const errData = tokenErr.response?.data;
          logger.error('X OAuth token exchange failed:', {
            mode,
            tokenEndpoint,
            status,
            error: errData?.error,
            description: errData?.error_description,
            clientId: clientId?.substring(0, 10) + '...',
            redirectUri,
          });

          const shouldTryNextMode = [400, 401, 403].includes(status);
          if (!shouldTryNextMode) {
            throw tokenErr;
          }
        }
      }
      if (tokenRes) break;
    }

    if (!tokenRes) {
      throw lastTokenError || new Error('X OAuth token exchange failed');
    }

    const accessToken = tokenRes.data.access_token;
    const grantedScopes = tokenRes.data.scope || null;
    logger.info('X OAuth token exchange succeeded', {
      tokenType: tokenRes.data.token_type,
      grantedScopes,
      hasRefreshToken: !!tokenRes.data.refresh_token,
      expiresIn: tokenRes.data.expires_in,
    });

    // Fetch X user profile via v2 API (requires app to be in an X Developer Project)
    let xData = null;
    try {
      const profileRes = await axios.get('https://api.twitter.com/2/users/me', {
        params: { 'user.fields': 'name,profile_image_url' },
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      xData = profileRes.data?.data;
    } catch (err1) {
      try {
        const profileRes2 = await axios.get('https://api.x.com/2/users/me', {
          params: { 'user.fields': 'name,profile_image_url' },
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        xData = profileRes2.data?.data;
      } catch (err2) {
        // Log full response bodies so we can diagnose the 403 cause
        logger.error('X v2 profile fetch failed on both hosts', {
          status1: err1.response?.status,
          body1: err1.response?.data,
          status2: err2.response?.status,
          body2: err2.response?.data,
          grantedScopes,
        });
      }
    }

    const xHandle = xData?.username;
    const xId = xData?.id ? String(xData.id) : null;
    const xName = xData?.name || xHandle;

    if (!xHandle) return redirectToCanonicalAuthError(res);

    // Authentik sync — source of truth for identity
    const xProfileForAuth = { id: xId, username: xHandle, name: xName, firstName: xName };
    const pnptvId = await AuthentikService.syncXUser(xProfileForAuth);
    if (pnptvId) {
      logger.info(`[XLogin] Authentik synced for X @${xHandle}: ${pnptvId}`);
    } else {
      logger.warn(`[XLogin] Authentik sync failed for X @${xHandle}, continuing login`);
    }

    // If already logged in via another method, prioritize linking to current session user
    if (req.session?.user?.id) {
      const existingId = req.session.user.id;

      // Clear x_id/x_user_id/twitter from any other user that has this X identity (prevents unique constraint violations)
      if (xId) {
        await query(
          `UPDATE users SET x_id = NULL, x_user_id = NULL, twitter = CASE WHEN twitter = $1 THEN NULL ELSE twitter END, updated_at = NOW()
           WHERE (x_id = $2 OR x_user_id = $2) AND id != $3`,
          [xHandle, xId, existingId]
        );
      }
      if (xHandle) {
        await query(
          `UPDATE users SET twitter = NULL, updated_at = NOW()
           WHERE twitter = $1 AND id != $2`,
          [xHandle, existingId]
        );
      }

      // Save handle, ID, and OAuth tokens to the correct columns
      const encAccessLink = encryptXToken(tokenRes.data.access_token);
      const encRefreshLink = tokenRes.data.refresh_token ? encryptXToken(tokenRes.data.refresh_token) : null;
      const expiresAtLink = tokenRes.data.expires_in
        ? new Date(Date.now() + tokenRes.data.expires_in * 1000)
        : new Date(Date.now() + 7200 * 1000);
      const scopesLink = tokenRes.data.scope || null;

      await query(
        `UPDATE users
         SET twitter                   = $1,
             x_id                      = COALESCE(x_id, $2),
             x_username                = $1,
             x_user_id                 = COALESCE(x_user_id, $2),
             x_access_token_encrypted  = $3,
             x_refresh_token_encrypted = COALESCE($4, x_refresh_token_encrypted),
             x_token_expires_at        = $5,
             x_oauth_scopes            = COALESCE($6, x_oauth_scopes),
             updated_at                = NOW()
         WHERE id = $7`,
        [xHandle, xId, encAccessLink, encRefreshLink, expiresAtLink, scopesLink, existingId]
      );
      // Mirror into x_accounts so xPostService/xAutoCampaignService can post from this creator
      XOAuthService.upsertAccount({
        adminId: existingId,
        adminUsername: xHandle,
        accessToken: tokenRes.data.access_token,
        refreshToken: tokenRes.data.refresh_token || null,
        expiresIn: tokenRes.data.expires_in || null,
        tokenScope: tokenRes.data.scope || null,
        tokenType: tokenRes.data.token_type || 'bearer',
        profile: { id: xId, username: xHandle, name: xName },
      }).catch(err => logger.warn('[XLogin] x_accounts mirror failed (link branch)', { userId: existingId, error: err.message }));
      // Persist Authentik UUID if available
      if (pnptvId) {
        query('UPDATE users SET pnptv_id = COALESCE(pnptv_id, $1), updated_at = NOW() WHERE id = $2 AND NOT EXISTS (SELECT 1 FROM users WHERE pnptv_id = $1 AND id != $2)', [pnptvId, existingId]).catch(() => {});
      }
      const { rows: updated } = await query(
        `SELECT id, pnptv_id, first_name, last_name, username, email,
                subscription_status, terms_accepted, photo_file_id, bio, language, telegram, twitter, x_id, role
         FROM users WHERE id = $1`,
        [existingId]
      );
      const user = updated[0];
      query(`UPDATE users SET last_login_at = NOW(), last_login_method = 'x', updated_at = NOW() WHERE id = $1`, [user.id]).catch(() => {});
      const xLinkSessionData = buildSession(user, { xHandle, last_login_method: 'x' });
      const fromSettings = req.session.xOAuthSettingsLink === true;
      delete req.session.xOAuthSettingsLink;
      await new Promise((resolve, reject) =>
        req.session.regenerate(err => (err ? reject(err) : resolve()))
      );
      req.session.user = xLinkSessionData;
      await new Promise((resolve, reject) =>
        req.session.save(err => (err ? reject(err) : resolve()))
      );
      // Provision all services — fire-and-forget
      provisionAllServices(user);
      logger.info(`Linked X @${xHandle} to existing session user ${user.id}`);
      // Same post-login sequence (email if missing → passkey → app) as fresh
      // X sign-ins. Users who linked X to an existing session may still lack
      // an email (e.g. an incognito test session created by a prior X login).
      const linkedAddEmailFlag = user.email ? '' : '&add_email=1';
      const returnTo = fromSettings ? '%2Fsettings%2Faccount' : '%2Ffeed';
      return res.redirect(`https://pnptv.app/login?post_login=x${linkedAddEmailFlag}&returnTo=${returnTo}`);
    }

    // Clear x_id/x_user_id from any other row that already holds this X identity
    // so the UNIQUE constraints never fire on INSERT or UPDATE below.
    if (xId) {
      await query(
        `UPDATE users SET x_id = NULL, x_user_id = NULL,
                          twitter = CASE WHEN twitter = $1 THEN NULL ELSE twitter END,
                          updated_at = NOW()
         WHERE (x_id = $2 OR x_user_id = $2)`,
        [xHandle, xId]
      ).catch(err => logger.warn('[XLogin] pre-create conflict clear failed', { error: err.message }));
    }

    const [firstName, ...nameParts] = (xName || xHandle).split(' ');
    const { user, isNew, ipBanned: xLoginIpBanned } = await findOrLinkUser({
      twitterHandle: xHandle,
      xId,
      firstName,
      lastName: nameParts.join(' ') || null,
      username: xHandle,
      ip: req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress,
    });

    if (xLoginIpBanned) {
      return redirectToCanonicalAuthError(res);
    }

    // Persist Authentik UUID if available and not yet stored
    if (pnptvId && (!user.pnptv_id || user.pnptv_id !== pnptvId)) {
      query('UPDATE users SET pnptv_id = $1, updated_at = NOW() WHERE id = $2 AND NOT EXISTS (SELECT 1 FROM users WHERE pnptv_id = $1 AND id != $2)', [pnptvId, user.id]).catch(() => {});
      user.pnptv_id = pnptvId;
    }

    if (isNew) {
      logger.info(`Created new user via X login: ${user.id} (@${xHandle})`);
    } else {
      logger.info(`Existing user login via X: ${user.id} (@${xHandle})`);
    }

    // Save OAuth tokens to the correct columns
    const encAccessLogin = encryptXToken(tokenRes.data.access_token);
    const encRefreshLogin = tokenRes.data.refresh_token ? encryptXToken(tokenRes.data.refresh_token) : null;
    const expiresAtLogin = tokenRes.data.expires_in
      ? new Date(Date.now() + tokenRes.data.expires_in * 1000)
      : new Date(Date.now() + 7200 * 1000);
    const scopesLogin = tokenRes.data.scope || null;
    await query(
      `UPDATE users
       SET x_username                = $1,
           twitter                   = COALESCE(twitter, $1),
           x_user_id                 = COALESCE(x_user_id, $2),
           x_id                      = COALESCE(x_id, $2),
           x_access_token_encrypted  = $3,
           x_refresh_token_encrypted = COALESCE($4, x_refresh_token_encrypted),
           x_token_expires_at        = $5,
           x_oauth_scopes            = COALESCE($6, x_oauth_scopes),
           last_login_at             = NOW(),
           last_login_method         = 'x',
           updated_at                = NOW()
       WHERE id = $7`,
      [xHandle, xId, encAccessLogin, encRefreshLogin, expiresAtLogin, scopesLogin, user.id]
    ).catch(err => logger.error('[XLogin] Failed to save X tokens:', err.message));
    // Mirror into x_accounts so xPostService/xAutoCampaignService can post from this creator
    XOAuthService.upsertAccount({
      adminId: user.id,
      adminUsername: xHandle,
      accessToken: tokenRes.data.access_token,
      refreshToken: tokenRes.data.refresh_token || null,
      expiresIn: tokenRes.data.expires_in || null,
      tokenScope: tokenRes.data.scope || null,
      tokenType: tokenRes.data.token_type || 'bearer',
      profile: { id: xId, username: xHandle, name: xName },
    }).catch(err => logger.warn('[XLogin] x_accounts mirror failed (login branch)', { userId: user.id, error: err.message }));
    const xLoginSessionData = buildSession(user, { xHandle, last_login_method: 'x' });
    await new Promise((resolve, reject) =>
      req.session.regenerate(err => (err ? reject(err) : resolve()))
    );
    req.session.user = xLoginSessionData;
    await new Promise((resolve, reject) =>
      req.session.save(err => (err ? reject(err) : resolve()))
    );
    // Provision all services (Matrix, default follows) — fire-and-forget
    provisionAllServices(user);
    if (isNew) {
      logger.info('[X Signup] new user via X', { userId: user.id, xHandle, hasEmail: !!user.email });
    }
    logger.info(`Web app X login: user ${user.id} via @${xHandle}`);
    // Route every X login through the post-login flow on /login so that:
    //   1. Users missing an email get prompted (recovery + magic-link + marketing).
    //   2. Users without a passkey get offered one for next-time convenience.
    // The X OAuth scope doesn't return email, so many linked accounts never had
    // one on file. `add_email=1` gates the email step; passkey prompt runs after.
    const addEmailFlag = user.email ? '' : '&add_email=1';
    return res.redirect(`https://pnptv.app/login?post_login=x${addEmailFlag}&returnTo=%2Ffeed`);
  } catch (error) {
    const status = error.response?.status;
    const logLevel = [401, 403].includes(status) ? 'warn' : 'error';
    logger[logLevel]('X OAuth callback error:', {
      message: error.message,
      status: status || null,
      details: error.response?.data || null,
    });
    return redirectToCanonicalAuthError(res);
  }
};

/**
 * GET /api/webapp/auth/status
 */
const authStatus = async (req, res) => {
  const user = req.session?.user;
  if (!user) return res.json({ authenticated: false });
  let isLifetimePrime = false;
  try {
    const r = await query(
      `SELECT 1 FROM user_entitlements WHERE user_id = $1 AND is_lifetime = true LIMIT 1`,
      [String(user.id)]
    );
    isLifetimePrime = r.rows.length > 0;
  } catch { /* non-critical — default false */ }
  return res.json({
    authenticated: true,
    user: {
      id: user.id,
      pnptvId: user.pnptvId,
      username: user.username,
      firstName: user.firstName,
      lastName: user.lastName,
      photoUrl: user.photoUrl,
      subscriptionStatus: user.subscriptionStatus,
      tier: user.tier || 'free',
      acceptedTerms: user.acceptedTerms,
      language: user.language,
      role: user.role || 'user',
      last_login_method: user.last_login_method || null,
      is_lifetime_prime: isLifetimePrime,
    },
  });
};

/**
 * POST /api/webapp/auth/logout
 */
const logout = (req, res) => {
  req.session.destroy(err => {
    if (err) {
      logger.error('Logout error:', err);
      return res.status(500).json({ error: 'Logout failed' });
    }
    res.clearCookie('__pnptv_sid');
    return res.json({ success: true });
  });
};

/**
 * GET /api/webapp/profile
 */
const getProfile = async (req, res) => {
  const user = req.session?.user;
  if (!user) return res.status(401).json({ error: 'Not authenticated' });

  try {
    const result = await query(
      `SELECT u.id, u.pnptv_id, u.telegram, u.username, u.first_name, u.last_name, u.bio, u.photo_file_id,
              u.cover_url,
              u.subscription_status, u.tier, u.plan_id, u.plan_expiry,
              u.language, u.interests, u.location_name, u.twitter,
              u.instagram, u.tiktok, u.youtube, u.email, u.last_login_method,
              u.terms_accepted, u.wof_photo_consent, u.content_disclaimer, u.created_at,
              u.date_of_birth, u.city, u.country, u.privacy,
              u.hide_from_regions,
              u.creator_status, u.creator_type, u.creator_price_usd,
              u.creator_verified, u.creator_featured, u.creator_subscriber_count,
              u.badges, u.is_pnptv_fam, u.pnptv_fam_since,
              u.pnptv_fam_welcome_seen_at, u.pnptv_fam_benefits_seen_at,
              u.pnptv_fam_feed_layout,
              u.crystal_creator_active_until, u.partner_badge_color,
              perf.id as perf_id, perf.is_available as perf_is_available,
              perf.base_price as perf_base_price, perf.total_calls as perf_total_calls,
              perf.total_rating as perf_total_rating, perf.rating_count as perf_rating_count,
              perf.availability_message as perf_availability_message,
              (SELECT il.color FROM invite_link_uses ilu JOIN invite_links il ON il.code = ilu.code
                WHERE ilu.user_id = u.id AND il.color IS NOT NULL ORDER BY ilu.redeemed_at ASC LIMIT 1) AS profile_color
       FROM users u
       LEFT JOIN performers perf ON perf.user_id = u.id AND perf.status = 'active'
       WHERE u.id = $1`,
      [user.id]
    );

    if (result.rows.length === 0) return res.status(404).json({ error: 'User not found' });

    const p = result.rows[0];
    const performerData = p.perf_id ? {
      id: p.perf_id,
      isAvailable: p.perf_is_available,
      basePrice: parseFloat(p.perf_base_price),
      averageRating: p.perf_rating_count > 0
        ? parseFloat((p.perf_total_rating / p.perf_rating_count).toFixed(2))
        : 0,
      totalCalls: p.perf_total_calls,
      availabilityMessage: p.perf_availability_message || null,
    } : null;

    // Compute the PRIME/BASIC/FREE label from active entitlements so the
    // badge next to the username is always accurate.
    const EntitlementAccessService = require('../../../services/entitlementAccessService');
    const label = await EntitlementAccessService.getUserLabel(p.id);

    const gamificationService = require('../../../services/gamificationService');
    const gamificationBadges = await gamificationService.getUserBadges(p.id).catch(() => []);

    return res.json({
      success: true,
      profile: {
        id: p.id,
        pnptvId: p.pnptv_id,
        username: p.username,
        firstName: p.first_name,
        lastName: p.last_name,
        bio: p.bio,
        photoUrl: p.photo_file_id,
        coverUrl: p.cover_url || null,
        subscriptionStatus: p.subscription_status,
        tier: p.tier || 'free',
        label,
        subscriptionPlan: p.plan_id,
        subscriptionExpires: p.plan_expiry,
        language: p.language,
        interests: p.interests,
        locationText: p.location_name,
        xHandle: p.twitter,
        instagramHandle: p.instagram,
        tiktokHandle: p.tiktok,
        youtubeHandle: p.youtube,
        memberSince: p.created_at,
        wofPhotoConsent: p.wof_photo_consent || false,
        contentDisclaimer: p.content_disclaimer || false,
        dateOfBirth: p.date_of_birth || null,
        city: p.city || null,
        country: p.country || null,
        email: p.email || null,
        lastLoginMethod: p.last_login_method || null,
        privacy: p.privacy || {},
        hideFromRegions: Array.isArray(p.hide_from_regions) ? p.hide_from_regions : [],
        autoShareToX: !!(p.privacy?.autoShareToX),
        creatorStatus: p.creator_status || 'none',
        creatorType: p.creator_type || null,
        creatorPriceUsd: p.creator_price_usd ? parseFloat(p.creator_price_usd) : null,
        creatorVerified: p.creator_verified || false,
        creatorFeatured: p.creator_featured || false,
        creatorSubscriberCount: p.creator_subscriber_count || 0,
        hasTelegram: !!p.telegram,
        badges: Array.isArray(p.badges) ? p.badges : [],
        pnptvFam: !!p.is_pnptv_fam,
        pnptvFamSince: p.pnptv_fam_since ? new Date(p.pnptv_fam_since).toISOString() : null,
        pnptvFamWelcomePending: !!p.is_pnptv_fam && !p.pnptv_fam_welcome_seen_at,
        pnptvFamBenefitsPending: !!p.is_pnptv_fam && !p.pnptv_fam_benefits_seen_at,
        pnptvFamFeedLayout: p.pnptv_fam_feed_layout || { mode: 'fam', shortcuts: [] },
        crystalCreator: !!(p.crystal_creator_active_until && new Date(p.crystal_creator_active_until) > new Date()),
        partnerBadgeColor: p.partner_badge_color || null,
        profileColor: p.profile_color || null,
        gamificationBadges,
        performerData,
      },
    });
  } catch (error) {
    logger.error('Get profile error:', error);
    return res.status(500).json({ error: 'Failed to load profile' });
  }
};

/**
 * POST /api/webapp/auth/forgot-password
 * Send password reset email.
 */
const forgotPassword = async (req, res) => {
  try {
    const email = (req.body.email || '').toLowerCase().trim();
    if (!email) return res.status(400).json({ error: 'Email is required' });

    const result = await query('SELECT id, first_name, email FROM users WHERE email = $1', [email]);
    // Always return 200 to avoid email enumeration
    if (result.rows.length === 0) return res.json({ success: true });

    const user = result.rows[0];
    // Ensure token table exists (idempotent)
    await query(`
      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMP NOT NULL,
        used BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    // Invalidate old tokens for this user
    await query('UPDATE password_reset_tokens SET used = TRUE WHERE user_id = $1 AND used = FALSE', [user.id]);

    const token = crypto.randomBytes(32).toString('hex');
    // Hash the token before persisting so a DB dump / backup leak doesn't
    // expose usable reset links. Raw token only travels in the email URL;
    // resetPassword compares the SHA256 of what the user submits.
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
    await query(
      'INSERT INTO password_reset_tokens (user_id, token, expires_at) VALUES ($1, $2, $3)',
      [user.id, tokenHash, expiresAt.toISOString()]
    );

    const resetUrl = `${process.env.WEBAPP_URL || 'https://pnptv.app'}/reset-password?token=${token}`;
    await emailService.send({
      to: email,
      subject: 'PNPtv – Restablecer contraseña',
      html: `
        <p>Hola ${user.first_name || 'usuario'},</p>
        <p>Recibimos una solicitud para restablecer tu contraseña en PNPtv.</p>
        <p><a href="${resetUrl}" style="background:#FF00CC;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;display:inline-block;margin:16px 0;">Restablecer contraseña</a></p>
        <p>Este enlace expira en 1 hora. Si no solicitaste esto, ignora este correo.</p>
      `,
    });

    logger.info(`Password reset email sent to ${email}`);
    return res.json({ success: true });
  } catch (error) {
    logger.error('Forgot password error:', error);
    return res.status(500).json({ error: 'Failed to send reset email' });
  }
};

/**
 * POST /api/webapp/auth/reset-password
 * Set new password using a reset token.
 */
const resetPassword = async (req, res) => {
  try {
    const { token, password } = req.body;
    if (!token || !password) return res.status(400).json({ error: 'Token and password are required' });
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });

    // Compare the SHA256 hash of the submitted token against the stored hash.
    // Tokens issued before this change were stored plaintext — they will fail
    // to match here, but those have a 1-hour expiry so the window closes
    // automatically. No backfill needed.
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const result = await query(
      `SELECT t.id, t.user_id, t.expires_at, u.email, u.first_name
       FROM password_reset_tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token = $1 AND t.used = FALSE`,
      [tokenHash]
    );
    if (result.rows.length === 0) return res.status(400).json({ error: 'Invalid or expired reset link.' });

    const row = result.rows[0];
    if (new Date() > new Date(row.expires_at)) {
      return res.status(400).json({ error: 'This reset link has expired. Please request a new one.' });
    }

    const passwordHash = await hashPassword(password);
    await query('UPDATE users SET password_hash = $1, session_version = COALESCE(session_version, 0) + 1, updated_at = NOW() WHERE id = $2', [passwordHash, row.user_id]);
    await query('UPDATE password_reset_tokens SET used = TRUE WHERE id = $1', [row.id]);

    logger.info(`Password reset successful for user ${row.user_id}`);
    return res.json({ success: true, message: 'Password updated successfully. You can now log in.' });
  } catch (error) {
    logger.error('Reset password error:', error);
    return res.status(500).json({ error: 'Failed to reset password' });
  }
};

/**
 * PUT /api/webapp/profile
 * Update editable profile fields.
 */
const updateProfile = async (req, res) => {
  const user = req.session?.user;
  if (!user) return res.status(401).json({ error: 'Not authenticated' });

  // Server-side max-length validation
  const MAX_LENGTHS = { username: 30, firstName: 100, lastName: 100, bio: 500, locationText: 200, xHandle: 50, instagramHandle: 50, tiktokHandle: 50, youtubeHandle: 100, country: 100, amazonWishlistUrl: 500 };
  for (const [key, max] of Object.entries(MAX_LENGTHS)) {
    if (req.body[key] && typeof req.body[key] === 'string' && req.body[key].length > max) {
      return res.status(400).json({ error: `${key} exceeds maximum length of ${max} characters` });
    }
  }

  // Amazon wishlist URL must be an amazon-owned domain (matches DB check
  // constraint in migration 327). Reject early with a clearer error message
  // than the raw Postgres constraint violation.
  if (req.body.amazonWishlistUrl !== undefined && req.body.amazonWishlistUrl !== null && req.body.amazonWishlistUrl !== '') {
    const url = String(req.body.amazonWishlistUrl).trim();
    const AMAZON_RE = /^https:\/\/(www\.)?(amazon\.(com|co\.uk|ca|com\.mx|com\.br|de|fr|it|es|co\.jp|com\.au|in)|amzn\.to|amzn\.eu|a\.co)\//i;
    if (!AMAZON_RE.test(url)) {
      return res.status(400).json({ error: 'Amazon wishlist URL must be a valid Amazon link (amazon.com, amzn.to, a.co, etc.)' });
    }
  }

  // Content moderation — reject descriptions containing forbidden terms
  // (CSAM, zoophilia, non-consent, bug chasing, IV drug use).
  try {
    const { assertCleanText } = require('../../../services/contentModerationFilter');
    if (req.body.bio) assertCleanText(req.body.bio, 'bio');
    if (req.body.firstName) assertCleanText(req.body.firstName, 'first name');
    if (req.body.lastName) assertCleanText(req.body.lastName, 'last name');
  } catch (err) {
    if (err.code === 'FORBIDDEN_CONTENT') {
      return res.status(400).json({ error: err.message, code: err.code, field: err.field, categories: err.categories });
    }
    throw err;
  }

  // Validate and check uniqueness of username if provided
  if (req.body.username !== undefined && req.body.username !== '') {
    const rawUsername = String(req.body.username).trim();
    if (!/^[a-zA-Z0-9_]{3,30}$/.test(rawUsername)) {
      return res.status(400).json({ error: 'Username must be 3–30 characters and contain only letters, numbers, or underscores' });
    }
    const existing = await query(
      `SELECT id FROM users WHERE UPPER(username) = UPPER($1) AND id != $2 AND is_deleted IS NOT TRUE AND username != '' AND UPPER(username) != 'ANONYMOUS'`,
      [rawUsername, user.id]
    );
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'That username is already taken' });
    }
  }

  // Validate language if provided
  const VALID_LANGS = ['en', 'es', 'pt', 'zh', 'zhTW', 'fr', 'de', 'th', 'it', 'tr', 'ru', 'nl', 'vi', 'ja', 'id', 'ar'];
  if (req.body.language !== undefined && !VALID_LANGS.includes(req.body.language)) {
    return res.status(400).json({ error: 'Unsupported language code' });
  }

  // Validate dateOfBirth if provided
  const { dateOfBirth } = req.body;
  if (dateOfBirth !== undefined && dateOfBirth !== null && dateOfBirth !== '') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) return res.status(400).json({ error: 'Invalid date of birth format' });
    const [dobYear, dobMonth, dobDay] = dateOfBirth.split('-').map(Number);
    if (!dobYear || !dobMonth || !dobDay || dobMonth > 12 || dobDay > 31) {
      return res.status(400).json({ error: 'Invalid date of birth' });
    }
    // Calendar-year age check — avoids UTC midnight off-by-one across timezones
    const now = new Date();
    let age = now.getUTCFullYear() - dobYear;
    if (now.getUTCMonth() + 1 < dobMonth || (now.getUTCMonth() + 1 === dobMonth && now.getUTCDate() < dobDay)) age--;
    // 18: mismo umbral que el asistente de onboarding y el alta de creadores.
    if (age < 18) return res.status(400).json({ error: 'AGE_REQUIREMENT_NOT_MET', message: 'You must be 18 or older to use this platform.' });
    if (dobYear > now.getUTCFullYear() || dateOfBirth > now.toISOString().split('T')[0]) {
      return res.status(400).json({ error: 'Date of birth cannot be in the future' });
    }
  }

  // Snapshot identity fields BEFORE the update so we can diff and alert admins
  // on any name/username change. Doing this in the same request as the write
  // avoids race conditions with concurrent updates. Failure to snapshot is
  // non-fatal — we just skip the alert rather than block the save.
  let identitySnapshot = null;
  const identityFieldsProvided =
    Object.prototype.hasOwnProperty.call(req.body, 'username') ||
    Object.prototype.hasOwnProperty.call(req.body, 'firstName') ||
    Object.prototype.hasOwnProperty.call(req.body, 'lastName');
  if (identityFieldsProvided) {
    try {
      const { rows } = await query(
        'SELECT username, first_name, last_name, telegram FROM users WHERE id = $1',
        [user.id]
      );
      if (rows[0]) identitySnapshot = rows[0];
    } catch (err) {
      logger.warn(`updateProfile: identity snapshot failed for user ${user.id}: ${err.message}`);
    }
  }

  try {
    const allowed = ['username', 'firstName', 'lastName', 'bio', 'locationText', 'interests', 'xHandle', 'instagramHandle', 'tiktokHandle', 'youtubeHandle', 'wofPhotoConsent', 'contentDisclaimer', 'language', 'dateOfBirth', 'country', 'amazonWishlistUrl', 'hideFromRegions', 'hypeBotEnabled'];
    const colMap  = {
      username: 'username',
      firstName: 'first_name', lastName: 'last_name', bio: 'bio',
      locationText: 'location_name', interests: 'interests',
      xHandle: 'twitter', instagramHandle: 'instagram', tiktokHandle: 'tiktok', youtubeHandle: 'youtube',
      wofPhotoConsent: 'wof_photo_consent',
      contentDisclaimer: 'content_disclaimer',
      language: 'language',
      dateOfBirth: 'date_of_birth',
      country: 'country',
      amazonWishlistUrl: 'amazon_wishlist_url',
      hideFromRegions: 'hide_from_regions',
      hypeBotEnabled: 'hype_bot_enabled',
    };

    const sets = [];
    const vals = [];
    allowed.forEach(key => {
      if (Object.prototype.hasOwnProperty.call(req.body, key)) {
        // Content disclaimer: once accepted, cannot be reverted
        if (key === 'contentDisclaimer') {
          if (req.body[key] !== true) return; // Only allow setting to true, ignore false/revert
          sets.push(`${colMap[key]} = $${sets.length + 1}`);
          vals.push(true);
          // Also record timestamp and IP
          const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim()
            || req.headers['x-real-ip']
            || req.socket?.remoteAddress
            || 'unknown';
          sets.push(`content_disclaimer_accepted_at = $${sets.length + 1}`);
          vals.push(new Date());
          sets.push(`content_disclaimer_accepted_ip = $${sets.length + 1}`);
          vals.push(clientIp);
          return;
        }
        sets.push(`${colMap[key]} = $${sets.length + 1}`);
        if (key === 'interests') {
          // DB column is text[] — parse comma-separated string to array
          const raw = req.body[key];
          if (!raw || raw.trim() === '') {
            vals.push(null);
          } else if (Array.isArray(raw)) {
            vals.push(raw.map(s => String(s).trim()).filter(Boolean));
          } else {
            vals.push(String(raw).split(',').map(s => s.trim()).filter(Boolean));
          }
        } else if (key === 'dateOfBirth') {
          // Store as DATE or null; empty string clears the field
          const rawDob = req.body[key];
          vals.push((!rawDob || rawDob === '') ? null : rawDob);
        } else if (key === 'hideFromRegions') {
          // Region-hide toggle — accept array of ISO tags like ["US","US-FL","CO"].
          // Reject unknown formats server-side so a bad client can't smuggle raw
          // strings that would then break the array-overlap filter later.
          const raw = req.body[key];
          const arr = Array.isArray(raw) ? raw : [];
          const clean = arr
            .map((s) => String(s || '').trim().toUpperCase())
            .filter((s) => /^[A-Z]{2}(-[A-Z0-9]{1,3})?$/.test(s))
            .slice(0, 100);
          vals.push(clean);
        } else {
          // Allow clearing fields (null / empty string → null)
          vals.push(req.body[key] === '' ? null : req.body[key]);
        }
      }
    });

    // Auto-derive location_name from country when provided and locationText was NOT also sent
    const countryProvided = Object.prototype.hasOwnProperty.call(req.body, 'country');
    const locationTextProvided = Object.prototype.hasOwnProperty.call(req.body, 'locationText');
    if (countryProvided && !locationTextProvided) {
      const countryVal = (req.body.country || '').trim();
      if (countryVal) {
        sets.push(`location_name = $${sets.length + 1}`);
        vals.push(countryVal);
      }
    }

    if (sets.length === 0) return res.status(400).json({ error: 'No fields to update' });

    vals.push(user.id);
    await query(
      `UPDATE users SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${vals.length}`,
      vals
    );

    // Invalidate Redis user cache so subsequent reads reflect new values
    try {
      const { cache } = require('../../../config/redis');
      await cache.del(`user:${user.id}`);
    } catch (cacheErr) {
      // Non-fatal — cache will expire naturally
      logger.warn(`Cache invalidation failed for user ${user.id}:`, cacheErr.message);
    }

    // Bust old-username resolve/tombstone caches so profile_username_redirects
    // fallback is reachable immediately (the DB trigger persists the old handle).
    if (identitySnapshot?.username &&
        Object.prototype.hasOwnProperty.call(req.body, 'username') &&
        String(req.body.username).trim().toLowerCase() !== identitySnapshot.username.toLowerCase()) {
      try {
        const { getRedis } = require('../../../config/redis');
        const redis = getRedis();
        const oldLower = identitySnapshot.username.toLowerCase();
        await Promise.all([
          redis.del(`resolve_uid:${oldLower}`),
          redis.del(`profile:404:${oldLower}`),
        ]);
      } catch { /* non-fatal */ }
    }

    // Refresh session fields if changed
    if (req.body.username  !== undefined && req.body.username !== '') req.session.user.username = req.body.username.trim();
    if (req.body.firstName !== undefined) req.session.user.firstName = req.body.firstName || req.session.user.firstName;
    if (req.body.lastName  !== undefined) req.session.user.lastName  = req.body.lastName  || null;
    if (req.body.language  !== undefined) req.session.user.language  = req.body.language;
    await new Promise((resolve, reject) =>
      req.session.save(err => (err ? reject(err) : resolve()))
    );

    // Write-through: if bio changed and user is an active creator, keep the
    // Directus performer record in sync so Videorama shows the same bio.
    if (Object.prototype.hasOwnProperty.call(req.body, 'bio') && user.creator_status === 'active') {
      try {
        const cmsController = require('./cmsCreatorController');
        const performer = await cmsController.getOrCreatePerformerForUser(user);
        if (performer) {
          const axios = require('axios');
          const DIRECTUS_URL = process.env.DIRECTUS_INTERNAL_URL || 'http://directus:8055';
          const DIRECTUS_TOKEN = process.env.DIRECTUS_ADMIN_TOKEN;
          await axios.patch(
            `${DIRECTUS_URL}/items/performers/${performer.id}`,
            { bio: req.body.bio || '' },
            { headers: { Authorization: `Bearer ${DIRECTUS_TOKEN}`, 'Content-Type': 'application/json' } }
          );
        }
      } catch (syncErr) {
        logger.warn(`Directus bio sync failed for user ${user.id}:`, syncErr.message);
      }
    }

    logger.info(`Profile updated: user ${user.id}`);

    // JIT sync to Zoho CRM so /admin + Zoho stay aligned with whatever
    // creators/performers edit in Creator Studio. Skips regular members to
    // avoid noise — only fires when user has an active creator/performer role.
    setImmediate(async () => {
      try {
        const { rows: roleRows } = await query(
          `SELECT 1 FROM users u
             LEFT JOIN performers p ON p.user_id = u.id
            WHERE u.id = $1
              AND (u.creator_status IN ('active','pending_review','approved','approved_hold')
                   OR p.status = 'active'
                   OR u.role IN ('creator','model','star','admin','superadmin'))
            LIMIT 1`,
          [user.id]
        );
        if (roleRows.length > 0) {
          const zohoSync = require('../../../services/zohoSyncService');
          await zohoSync.syncOneUser(String(user.id));
        }
      } catch (err) {
        logger.warn('updateProfile: Zoho JIT sync failed (non-fatal)', { userId: user.id, error: err.message });
      }
    });

    // Fire-and-forget admin alert on identity change. Never awaited so
    // Telegram latency can't slow the response. Skip if we couldn't
    // snapshot (already logged), no identity fields were provided, or
    // nothing actually changed.
    if (identitySnapshot) {
      const changes = [];
      const norm = (v) => (v === undefined || v === null) ? '' : String(v).trim();
      const oldU = norm(identitySnapshot.username);
      const oldF = norm(identitySnapshot.first_name);
      const oldL = norm(identitySnapshot.last_name);
      const newU = Object.prototype.hasOwnProperty.call(req.body, 'username') ? norm(req.body.username) : oldU;
      const newF = Object.prototype.hasOwnProperty.call(req.body, 'firstName') ? norm(req.body.firstName) : oldF;
      const newL = Object.prototype.hasOwnProperty.call(req.body, 'lastName') ? norm(req.body.lastName) : oldL;
      if (oldU !== newU) changes.push({ field: 'username', old: oldU, new: newU });
      if (oldF !== newF) changes.push({ field: 'first name', old: oldF, new: newF });
      if (oldL !== newL) changes.push({ field: 'last name', old: oldL, new: newL });

      if (changes.length > 0) {
        (async () => {
          try {
            const { alertAdmins, escape } = require('../../../services/adminAlertService');
            const APP_URL = (process.env.APP_PUBLIC_URL || 'https://pnptv.app').replace(/\/$/, '');
            const displayCurrent = newF || newU || user.id;
            const lines = [
              `🪪 <b>Identity change on PNPtv!</b>`,
              ``,
              `User: <b>${escape(displayCurrent)}</b> (id <code>${escape(user.id)}</code>${identitySnapshot.telegram ? ` · TG <code>${escape(identitySnapshot.telegram)}</code>` : ''})`,
              ``,
              ...changes.map(c => `• ${escape(c.field)}: <code>${escape(c.old || '(empty)')}</code> → <code>${escape(c.new || '(empty)')}</code>`),
              ``,
              `<a href="${APP_URL}/admin/moderation/username-history">Review in Moderation</a>`,
            ];
            await alertAdmins(lines.join('\n'), { silent: true });
          } catch (alertErr) {
            logger.warn(`updateProfile: admin identity alert failed for user ${user.id}: ${alertErr.message}`);
          }
        })();
      }
    }

    // Bust the public-profile Redis cache so visitors see the updated profile
    // within one natural TTL cycle rather than waiting up to 90 s.
    setImmediate(async () => {
      try {
        const { getRedis } = require('../../../config/redis');
        const redis = getRedis();
        const pattern = `profile:public:${user.id}:*`;
        let redisCursor = '0';
        do {
          const [nextCursor, keys] = await redis.scan(redisCursor, 'MATCH', pattern, 'COUNT', 50);
          redisCursor = nextCursor;
          if (keys.length > 0) await redis.del(...keys);
        } while (redisCursor !== '0');
      } catch { /* non-fatal */ }
    });

    return res.json({ success: true });
  } catch (error) {
    logger.error('Update profile error:', error);
    return res.status(500).json({ error: 'Failed to update profile' });
  }
};

/**
 * POST /api/webapp/profile/telegram/link
 * Link an existing PNPtv account to a Telegram account using the official
 * Telegram Login Widget payload. Proof of ownership = signed widget hash.
 *
 * Body: { id, first_name, last_name?, username?, photo_url?, auth_date, hash }
 *
 * If the logged-in user has no username yet (or the placeholder 'ANONYMOUS'),
 * the Telegram @username is auto-adopted — matches the existing error message
 * in updateProfile ("Link your Telegram account to use your Telegram username.").
 */
const linkTelegram = async (req, res) => {
  const sessionUser = req.session?.user;
  if (!sessionUser) return res.status(401).json({ success: false, error: 'Not authenticated' });

  const { id, first_name, last_name, username, photo_url, auth_date, hash } = req.body || {};
  if (!id || !hash || !auth_date) {
    return res.status(400).json({ success: false, error: 'Missing required Telegram auth fields' });
  }

  const isValid = verifyTelegramAuth(req.body);
  const skipVerification = process.env.SKIP_TELEGRAM_HASH_VERIFICATION === 'true'
    && process.env.NODE_ENV !== 'production';
  if (!isValid && !skipVerification) {
    logger.warn('[TelegramLink] Hash verification failed', { userId: sessionUser.id, tgId: id });
    return res.status(401).json({ success: false, error: 'Invalid Telegram authentication data' });
  }

  const telegramId = String(id);

  try {
    const existing = await query(
      'SELECT id FROM users WHERE telegram = $1 AND id != $2 AND is_active = true LIMIT 1',
      [telegramId, sessionUser.id]
    );
    if (existing.rows.length > 0) {
      return res.status(409).json({
        success: false,
        error: 'This Telegram account is already linked to another PNPtv account.',
      });
    }

    const currentRow = await query(
      'SELECT username, telegram FROM users WHERE id = $1',
      [sessionUser.id]
    );
    const current = currentRow.rows[0];
    if (!current) return res.status(404).json({ success: false, error: 'User not found' });

    const currentUsername = (current.username || '').trim();
    const hasRealUsername = currentUsername !== '' && currentUsername.toUpperCase() !== 'ANONYMOUS';

    let adoptedUsername = null;
    const tgUsername = username ? String(username).replace(/^@+/, '').trim() : '';
    if (!hasRealUsername && tgUsername && /^[a-zA-Z0-9_]{3,30}$/.test(tgUsername)) {
      // Only adopt if the tg username isn't already taken by another account.
      const taken = await query(
        `SELECT id FROM users WHERE UPPER(username) = UPPER($1) AND id != $2
           AND is_deleted IS NOT TRUE AND username != '' AND UPPER(username) != 'ANONYMOUS'
         LIMIT 1`,
        [tgUsername, sessionUser.id]
      );
      if (taken.rows.length === 0) {
        adoptedUsername = tgUsername;
      }
    }

    if (adoptedUsername) {
      await query(
        'UPDATE users SET telegram = $1, username = $2, updated_at = NOW() WHERE id = $3',
        [telegramId, adoptedUsername, sessionUser.id]
      );
    } else {
      await query(
        'UPDATE users SET telegram = $1, updated_at = NOW() WHERE id = $2',
        [telegramId, sessionUser.id]
      );
    }

    try {
      const { cache } = require('../../../config/redis');
      await cache.del(`user:${sessionUser.id}`);
    } catch (cacheErr) {
      logger.warn(`[TelegramLink] Cache invalidation failed for user ${sessionUser.id}: ${cacheErr.message}`);
    }

    if (adoptedUsername) req.session.user.username = adoptedUsername;
    await new Promise((resolve, reject) =>
      req.session.save(err => (err ? reject(err) : resolve()))
    );

    logger.info(`[TelegramLink] User ${sessionUser.id} linked Telegram ${telegramId}${adoptedUsername ? ` (adopted @${adoptedUsername})` : ''}`);
    return res.json({
      success: true,
      telegram: telegramId,
      username: adoptedUsername || current.username,
      adoptedUsername: !!adoptedUsername,
    });
  } catch (error) {
    logger.error('[TelegramLink] Link error:', error);
    return res.status(500).json({ success: false, error: 'Failed to link Telegram account' });
  }
};

/**
 * POST /api/webapp/profile/telegram/unlink
 * Remove the Telegram linkage from the current user.
 */
const unlinkTelegram = async (req, res) => {
  const sessionUser = req.session?.user;
  if (!sessionUser) return res.status(401).json({ success: false, error: 'Not authenticated' });

  try {
    // Do not allow unlinking if Telegram is the only login method (no email set + no password_hash).
    const row = await query(
      'SELECT email, password_hash, pnptv_id FROM users WHERE id = $1',
      [sessionUser.id]
    );
    const r = row.rows[0];
    const placeholderEmail = r?.email && /@telegram\.pnptv\.app$/i.test(r.email);
    const hasRealEmail = r?.email && !placeholderEmail;
    if (!hasRealEmail && !r?.password_hash) {
      return res.status(409).json({
        success: false,
        error: 'Set an email + password before unlinking Telegram, otherwise you will lose access to this account.',
      });
    }

    await query(
      'UPDATE users SET telegram = NULL, updated_at = NOW() WHERE id = $1',
      [sessionUser.id]
    );

    try {
      const { cache } = require('../../../config/redis');
      await cache.del(`user:${sessionUser.id}`);
    } catch (cacheErr) {
      logger.warn(`[TelegramLink] Cache invalidation failed for user ${sessionUser.id}: ${cacheErr.message}`);
    }

    logger.info(`[TelegramLink] User ${sessionUser.id} unlinked Telegram`);
    return res.json({ success: true });
  } catch (error) {
    logger.error('[TelegramLink] Unlink error:', error);
    return res.status(500).json({ success: false, error: 'Failed to unlink Telegram account' });
  }
};

/**
 * GET /api/webapp/mastodon/feed
 */
const getMastodonFeed = async (req, res) => {
  try {
    const mastodonInstance = process.env.MASTODON_INSTANCE || process.env.MASTODON_BASE_URL || 'https://mastodon.social';
    const mastodonAccount = process.env.MASTODON_ACCOUNT_ID;
    const mastodonToken = process.env.MASTODON_ACCESS_TOKEN;
    const limit = Math.min(parseInt(req.query.limit, 10) || 10, 20);

    const authHeaders = { Accept: 'application/json' };
    if (mastodonToken) authHeaders['Authorization'] = `Bearer ${mastodonToken}`;

    let feedUrl;
    if (mastodonAccount) {
      feedUrl = `${mastodonInstance}/api/v1/accounts/${mastodonAccount}/statuses?limit=${limit}&exclude_replies=true`;
    } else if (mastodonToken) {
      feedUrl = `${mastodonInstance}/api/v1/timelines/home?limit=${limit}`;
    } else {
      feedUrl = `${mastodonInstance}/api/v1/timelines/public?limit=${limit}&local=true`;
    }

    const response = await axios.get(feedUrl, { timeout: 5000, headers: authHeaders });

    const posts = (response.data || []).map(post => ({
      id: post.id,
      content: post.content,
      createdAt: post.created_at,
      url: post.url,
      account: { username: post.account?.username, displayName: post.account?.display_name, avatar: post.account?.avatar },
      mediaAttachments: (post.media_attachments || []).map(m => ({ type: m.type, url: m.url, previewUrl: m.preview_url })),
      favouritesCount: post.favourites_count,
      reblogsCount: post.reblogs_count,
      repliesCount: post.replies_count,
    }));

    return res.json({ success: true, posts });
  } catch (error) {
    logger.error(`Mastodon feed error: ${error.message}`);
    return res.json({ success: true, posts: [], message: 'Mastodon feed temporarily unavailable' });
  }
};

/**
 * POST /api/webapp/profile/avatar
 * Upload and update user profile avatar
 */
const uploadAvatar = async (req, res) => {
  const user = req.session?.user;
  if (!user) return res.status(401).json({ error: 'Not authenticated' });

  if (!req.file) return res.status(400).json({ error: 'No file provided' });

  try {
    const { buffer } = req.file;

    // --- MAGIC BYTE VALIDATION ---
    // Never trust client-supplied Content-Type; inspect actual file bytes.
    const ALLOWED_AVATAR_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
    const detected = await FileType.fromBuffer(buffer);
    const detectedMime = detected?.mime;

    if (!detectedMime || !ALLOWED_AVATAR_MIMES.has(detectedMime)) {
      logger.warn('uploadAvatar: rejected file — magic bytes do not match allowed image types', {
        userId: user.id,
        claimedMime: req.file.mimetype,
        detectedMime: detectedMime || 'unknown',
      });
      return res.status(400).json({ error: 'Only image files (jpg, png, webp, gif) are allowed' });
    }

    const isGif = detectedMime === 'image/gif';
    const filename = `${user.id}-${Date.now()}.${isGif ? 'gif' : 'webp'}`;
    const uploadDir = path.join(__dirname, '../../../../../public/uploads/avatars');
    const filePath = path.join(uploadDir, filename);
    const relativeUrl = `/uploads/avatars/${filename}`;

    await fs.mkdir(uploadDir, { recursive: true });

    // Step 1: Process image and write to disk (GIFs saved as-is to preserve animation)
    if (isGif) {
      await fs.writeFile(filePath, buffer);
    } else {
      await sharp(buffer, { failOn: 'none' })
        .rotate()
        .withMetadata(false)
        .resize(256, 256, { fit: 'cover', position: 'center' })
        .webp({ quality: 75, progressive: true })
        .toFile(filePath);
    }

    // Step 2: UPDATE database FIRST (atomic PostgreSQL row-level lock).
    // This is the race-condition fix: whichever concurrent upload commits last
    // wins and becomes the canonical filename in the DB. The cleanup below
    // then uses the DB value as the truth, so stale files from the losing
    // upload are always removed regardless of ordering.
    await query(
      'UPDATE users SET photo_file_id = $1, updated_at = NOW() WHERE id = $2',
      [relativeUrl, user.id]
    );

    // Step 3: Clean up old avatar files AFTER the DB is updated.
    // Re-read the DB to get the current canonical filename (handles the race:
    // another concurrent request may have already updated it).
    try {
      const currentRow = await query('SELECT photo_file_id FROM users WHERE id = $1', [user.id]);
      const canonicalUrl = currentRow.rows[0]?.photo_file_id || relativeUrl;
      const canonicalFilename = path.basename(canonicalUrl);
      const allFiles = await fs.readdir(uploadDir);
      const staleFiles = allFiles.filter(f => f.startsWith(`${user.id}-`) && f !== canonicalFilename);
      for (const staleFile of staleFiles) {
        await fs.unlink(path.join(uploadDir, staleFile));
      }
    } catch (cleanupErr) {
      // Non-fatal: log but do not fail the request
      logger.warn('uploadAvatar: cleanup error (non-fatal)', { userId: user.id, err: cleanupErr.message });
    }

    req.session.user.photoUrl = relativeUrl;
    await new Promise((resolve, reject) =>
      req.session.save(err => (err ? reject(err) : resolve()))
    );

    logger.info(`Avatar uploaded: user ${user.id} → ${filename}`);

    // Matrix avatar sync removed

    return res.json({ success: true, photoUrl: relativeUrl });
  } catch (error) {
    logger.error('Avatar upload error:', error);
    return res.status(500).json({ error: 'Failed to upload avatar' });
  }
};

/**
 * POST /api/webapp/profile/cover
 * Upload the current user's profile cover (banner) image.
 * Mirrors uploadAvatar: magic-byte verification, sharp resize + webp,
 * DB-first commit, stale file cleanup.
 */
const uploadCover = async (req, res) => {
  const user = req.session?.user;
  if (!user) return res.status(401).json({ error: 'Not authenticated' });

  if (!req.file) return res.status(400).json({ error: 'No file provided' });

  try {
    const { buffer } = req.file;

    const ALLOWED_COVER_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
    const detected = await FileType.fromBuffer(buffer);
    const detectedMime = detected?.mime;

    if (!detectedMime || !ALLOWED_COVER_MIMES.has(detectedMime)) {
      logger.warn('uploadCover: rejected file — magic bytes do not match allowed image types', {
        userId: user.id,
        claimedMime: req.file.mimetype,
        detectedMime: detectedMime || 'unknown',
      });
      return res.status(400).json({ error: 'Only image files (jpg, png, webp, gif) are allowed' });
    }

    const isGif = detectedMime === 'image/gif';
    const filename = `${user.id}-${Date.now()}.${isGif ? 'gif' : 'webp'}`;
    const uploadDir = path.join(__dirname, '../../../../../public/uploads/covers');
    const filePath = path.join(uploadDir, filename);
    const relativeUrl = `/uploads/covers/${filename}`;

    await fs.mkdir(uploadDir, { recursive: true });

    // Cover aspect ~16:9 wide banner; resize to 1200x420 max (2× the 600x210
    // display size for retina) and compress. GIFs saved as-is to keep animation.
    if (isGif) {
      await fs.writeFile(filePath, buffer);
    } else {
      await sharp(buffer, { failOn: 'none' })
        .rotate()
        .withMetadata(false)
        .resize(1200, 420, { fit: 'cover', position: 'center' })
        .webp({ quality: 80, progressive: true })
        .toFile(filePath);
    }

    await query(
      'UPDATE users SET cover_url = $1, updated_at = NOW() WHERE id = $2',
      [relativeUrl, user.id]
    );

    // Stale file cleanup — DB is the source of truth for the canonical filename.
    try {
      const currentRow = await query('SELECT cover_url FROM users WHERE id = $1', [user.id]);
      const canonicalUrl = currentRow.rows[0]?.cover_url || relativeUrl;
      const canonicalFilename = path.basename(canonicalUrl);
      const allFiles = await fs.readdir(uploadDir);
      const staleFiles = allFiles.filter(f => f.startsWith(`${user.id}-`) && f !== canonicalFilename);
      for (const staleFile of staleFiles) {
        await fs.unlink(path.join(uploadDir, staleFile));
      }
    } catch (cleanupErr) {
      logger.warn('uploadCover: cleanup error (non-fatal)', { userId: user.id, err: cleanupErr.message });
    }

    logger.info(`Cover uploaded: user ${user.id} → ${filename}`);

    return res.json({ success: true, coverUrl: relativeUrl });
  } catch (error) {
    logger.error('Cover upload error:', error);
    return res.status(500).json({ error: 'Failed to upload cover' });
  }
};

/**
 * DELETE /api/webapp/profile/avatar
 * Remove the current user's profile picture.
 */
const deleteAvatar = async (req, res) => {
  const user = req.session?.user;
  if (!user) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const current = await query('SELECT photo_file_id FROM users WHERE id = $1', [user.id]);
    const oldUrl = current.rows[0]?.photo_file_id;

    await query('UPDATE users SET photo_file_id = NULL, updated_at = NOW() WHERE id = $1', [user.id]);

    // Delete the file from disk (non-fatal if missing)
    if (oldUrl && oldUrl.startsWith('/uploads/avatars/')) {
      const filePath = require('path').join(__dirname, '../../../../../public', oldUrl);
      require('fs').promises.unlink(filePath).catch(() => {});
    }

    req.session.user.photoUrl = null;
    await new Promise((resolve, reject) =>
      req.session.save(err => (err ? reject(err) : resolve()))
    );

    return res.json({ success: true });
  } catch (error) {
    logger.error('Avatar delete error:', error);
    return res.status(500).json({ error: 'Failed to remove avatar' });
  }
};

/**
 * DELETE /api/webapp/profile/cover
 * Remove the current user's cover image.
 */
const deleteCover = async (req, res) => {
  const user = req.session?.user;
  if (!user) return res.status(401).json({ error: 'Not authenticated' });
  try {
    await query('UPDATE users SET cover_url = NULL, updated_at = NOW() WHERE id = $1', [user.id]);
    return res.json({ success: true });
  } catch (error) {
    logger.error('Cover delete error:', error);
    return res.status(500).json({ error: 'Failed to remove cover' });
  }
};

/**
 * POST /api/webapp/auth/x/unlink
 * Unlinks X/Twitter identity from the current session user.
 */
const unlinkX = async (req, res) => {
  const sessionUser = req.session?.user;
  if (!sessionUser?.id) {
    return res.status(401).json({ success: false, error: 'Not authenticated' });
  }

  try {
    await query(
      `UPDATE users SET twitter = NULL, x_id = NULL, x_user_id = NULL, x_username = NULL,
              x_access_token_encrypted = NULL, x_refresh_token_encrypted = NULL,
              x_token_expires_at = NULL, updated_at = NOW()
       WHERE id = $1`,
      [sessionUser.id],
      { cache: false }
    );

    logger.info(`[X] Unlinked X account for user ${sessionUser.id}`);

    // Update session
    const hasTelegram = !!req.session.user?.auth_methods?.telegram;

    if (!hasTelegram) {
      // X was the only auth method — destroy session
      return req.session.destroy((err) => {
        if (err) logger.error('[X] Session destroy error during unlink:', err);
        res.clearCookie('__pnptv_sid');
        return res.json({ success: true, message: 'X account unlinked. You have been logged out.' });
      });
    }

    // Other auth methods remain — update session in place
    req.session.user.xHandle = null;
    req.session.user.auth_methods = {
      ...req.session.user.auth_methods,
      x: false,
    };
    await new Promise((resolve, reject) =>
      req.session.save(err => (err ? reject(err) : resolve()))
    );

    return res.json({ success: true, message: 'X account unlinked successfully' });
  } catch (err) {
    logger.error('[X] unlinkX error:', err);
    return res.status(500).json({ success: false, error: 'Failed to unlink X account' });
  }
};

/**
 * POST /api/webapp/auth/telegram/widget
 * Authenticates a user via the official Telegram Login Widget callback.
 *
 * The widget POSTs all user fields + hash directly to us (via window.onTelegramAuth).
 * We verify the hash with the bot token, find-or-create the user, regenerate the
 * session ID to prevent fixation, then return a session cookie.
 *
 * Verification algorithm (per https://core.telegram.org/widgets/login):
 *   1. data-check-string = alphabetically sorted "key=value" pairs joined by "\n"
 *   2. secret_key = SHA256(bot_token)  — plain hash, NOT HMAC
 *   3. hash = HMAC-SHA256(secret_key, data-check-string) in hex
 */
const telegramWidgetAuth = async (req, res) => {
  try {
    const { id, first_name, last_name, username, photo_url, auth_date, hash } = req.body || {};

    if (!id || !hash || !auth_date) {
      return res.status(400).json({ success: false, error: 'Missing required Telegram auth fields' });
    }

    // Verify the Telegram widget hash using the shared helper
    const isValid = verifyTelegramAuth(req.body);
    const skipVerification = process.env.SKIP_TELEGRAM_HASH_VERIFICATION === 'true'
      && process.env.NODE_ENV !== 'production';

    if (!isValid && !skipVerification) {
      logger.warn('[TelegramWidget] Hash verification failed', { userId: id });
      return res.status(401).json({ success: false, error: 'Invalid authentication data' });
    }

    if (skipVerification && !isValid) {
      logger.warn('[TelegramWidget] DEVELOPMENT: hash verification bypassed', { userId: id });
    }

    const telegramId = String(id);

    // Authentik sync — source of truth for identity
    const authentikResult = await AuthentikService.syncTelegramUser({ id: telegramId, first_name, username });
    const pnptvId = authentikResult?.uuid;
    if (pnptvId) {
      logger.info(`[TelegramWidget] Authentik synced for Telegram ${telegramId}: ${pnptvId}`);
    } else {
      logger.warn(`[TelegramWidget] Authentik sync failed for Telegram ${telegramId}, continuing login`);
    }

    const { user, isNew, ipBanned: tgWidgetIpBanned } = await findOrLinkUser({
      telegramId,
      firstName: first_name || null,
      lastName: last_name || null,
      username: username || null,
      photoFileId: photo_url || null,
      ip: req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress,
    });

    if (tgWidgetIpBanned) {
      return res.status(403).json({ success: false, error: 'Account suspended' });
    }

    if (user.tier === 'banned') {
      logger.warn('[TelegramWidget] Banned user attempted login', { userId: user.id });
      return res.status(403).json({ success: false, error: 'Account suspended' });
    }

    // Persist Authentik UUID if available and not yet stored
    if (pnptvId && (!user.pnptv_id || user.pnptv_id !== pnptvId)) {
      query('UPDATE users SET pnptv_id = $1, updated_at = NOW() WHERE id = $2 AND NOT EXISTS (SELECT 1 FROM users WHERE pnptv_id = $1 AND id != $2)', [pnptvId, user.id]).catch(() => {});
      user.pnptv_id = pnptvId;
    }

    if (isNew) {
      logger.info(`[TelegramWidget] New user created: ${user.id} (@${user.username})`);
    } else {
      logger.info(`[TelegramWidget] Existing user login: ${user.id} (@${user.username})`);
    }

    query(`UPDATE users SET last_login_at = NOW(), last_login_method = 'telegram', updated_at = NOW() WHERE id = $1`, [user.id]).catch(() => {});
    const sessionData = buildSession(user, { photoUrl: photo_url || user.photo_file_id, last_login_method: 'telegram' });

    // Regenerate session ID to prevent session fixation attacks
    await new Promise((resolve, reject) =>
      req.session.regenerate(err => (err ? reject(err) : resolve()))
    );

    req.session.user = sessionData;

    await new Promise((resolve, reject) =>
      req.session.save(err => (err ? reject(err) : resolve()))
    );

    // Provision all services (Matrix, default follows) — fire-and-forget
    provisionAllServices(user);

    return res.json({
      success: true,
      isNew,
      user: {
        id: user.id,
        pnptvId: user.pnptv_id || pnptvId,
        username: user.username,
        firstName: user.first_name,
        lastName: user.last_name,
        photoUrl: photo_url || user.photo_file_id,
        subscriptionStatus: user.subscription_status,
        tier: user.tier || 'free',
        role: user.role || 'user',
        termsAccepted: user.terms_accepted,
      },
    });
  } catch (error) {
    logger.error('[TelegramWidget] Auth error:', error);
    return res.status(500).json({ success: false, error: 'Authentication failed. Please try again.' });
  }
};

const getXAutoPostSettings = async (req, res) => {
  const sessionUser = req.session?.user;
  if (!sessionUser?.id) return res.status(401).json({ success: false, error: 'Not authenticated' });
  try {
    const { rows } = await query(
      `SELECT u.x_auto_post_live, u.x_auto_post_video, u.x_auto_post_availability,
              EXISTS (SELECT 1 FROM x_accounts WHERE created_by = u.id AND is_active = TRUE) AS x_linked
         FROM users u WHERE u.id = $1 LIMIT 1`,
      [sessionUser.id]
    );
    if (!rows[0]) return res.status(404).json({ success: false, error: 'User not found' });
    return res.json({
      live: !!rows[0].x_auto_post_live,
      video: !!rows[0].x_auto_post_video,
      availability: !!rows[0].x_auto_post_availability,
      xLinked: !!rows[0].x_linked,
    });
  } catch (err) {
    logger.error('[getXAutoPostSettings]', { userId: sessionUser.id, error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to load settings' });
  }
};

const updateXAutoPostSettings = async (req, res) => {
  const sessionUser = req.session?.user;
  if (!sessionUser?.id) return res.status(401).json({ success: false, error: 'Not authenticated' });
  const body = req.body || {};
  const live = body.live === undefined ? null : !!body.live;
  const video = body.video === undefined ? null : !!body.video;
  const availability = body.availability === undefined ? null : !!body.availability;
  if (live === null && video === null && availability === null) {
    return res.status(400).json({ success: false, error: 'Provide at least one of: live, video, availability' });
  }
  try {
    await query(
      `UPDATE users SET
         x_auto_post_live         = COALESCE($1, x_auto_post_live),
         x_auto_post_video        = COALESCE($2, x_auto_post_video),
         x_auto_post_availability = COALESCE($3, x_auto_post_availability),
         updated_at = NOW()
       WHERE id = $4`,
      [live, video, availability, sessionUser.id]
    );
    const { rows } = await query(
      `SELECT u.x_auto_post_live, u.x_auto_post_video, u.x_auto_post_availability,
              EXISTS (SELECT 1 FROM x_accounts WHERE created_by = u.id AND is_active = TRUE) AS x_linked
         FROM users u WHERE u.id = $1 LIMIT 1`,
      [sessionUser.id]
    );
    return res.json({
      live: !!rows[0].x_auto_post_live,
      video: !!rows[0].x_auto_post_video,
      availability: !!rows[0].x_auto_post_availability,
      xLinked: !!rows[0].x_linked,
    });
  } catch (err) {
    logger.error('[updateXAutoPostSettings]', { userId: sessionUser.id, error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to update settings' });
  }
};

/**
 * POST /api/webapp/auth/add-recovery-email
 * Attach a recovery email to the current session user. Intended for accounts
 * created via X OAuth (which does not return an email in scope) so users can
 * recover access if the X integration is ever revoked. Sends a verification
 * link — the email is stored immediately but flagged unverified until clicked.
 */
const addRecoveryEmail = async (req, res) => {
  const sessionUser = req.session?.user;
  if (!sessionUser) return res.status(401).json({ error: 'Not authenticated' });

  const raw = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!raw || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }

  try {
    const conflict = await query(
      `SELECT id FROM users WHERE LOWER(email) = $1 AND id != $2 AND COALESCE(is_deleted, false) = false LIMIT 1`,
      [raw, sessionUser.id]
    );
    if (conflict.rows.length > 0) {
      return res.status(409).json({ error: 'That email is already in use by another account.' });
    }

    // Snapshot previous email before overwriting — email-collection campaign
    // attribution needs to know whether this user was going from empty → set.
    const beforeRow = await query('SELECT email FROM users WHERE id = $1', [sessionUser.id]);
    const previousEmail = beforeRow.rows[0]?.email || '';

    await query(
      `UPDATE users SET email = $1, email_verified = false, updated_at = NOW() WHERE id = $2`,
      [raw, sessionUser.id]
    );

    // Email-collection campaign (2026-10-03) attribution — mirror of the hook
    // in POST /api/webapp/settings/change-email. Only fires when previous email
    // was empty AND user is in the campaign DM audience.
    if (!previousEmail.trim()) {
      try {
        const { getRedis } = require('../../../config/redis');
        const r = getRedis();
        const CAMPAIGN = 'email-collect-2026-10-03';
        const DEDUP_KEY   = `pnpapp:broadcast:dedup:${CAMPAIGN}`;
        const AWARDED_KEY = `pnpapp:broadcast:awarded:${CAMPAIGN}`;
        const inAudience = await r.sismember(DEDUP_KEY, String(sessionUser.id));
        if (inAudience) {
          const added = await r.sadd(AWARDED_KEY, String(sessionUser.id));
          if (added === 1) {
            const tokenLedger = require('../../../services/tokenLedgerService');
            await tokenLedger.credit({
              userId: sessionUser.id,
              balanceDelta: 20,
              reason: 'admin_grant',
              sourceType: 'campaign',
              sourceId: CAMPAIGN,
              actorId: 'system',
              metadata: { campaign: CAMPAIGN, bonus: 20, trigger: 'add-recovery-email' },
            });
            await r.expire(AWARDED_KEY, 30 * 86400);
            logger.info('[addRecoveryEmail] +20 Ru$h bonus granted', { userId: sessionUser.id, campaign: CAMPAIGN });
          }
        }
      } catch (bonusErr) {
        logger.warn('[addRecoveryEmail] campaign bonus skipped', { userId: sessionUser.id, error: bonusErr.message });
      }
    }

    await query(`
      CREATE TABLE IF NOT EXISTS email_verification_tokens (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMP NOT NULL,
        used BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await query('UPDATE email_verification_tokens SET used = TRUE WHERE user_id = $1 AND used = FALSE', [sessionUser.id]);
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await query(
      'INSERT INTO email_verification_tokens (user_id, token, expires_at) VALUES ($1, $2, $3)',
      [sessionUser.id, token, expiresAt.toISOString()]
    );

    const verifyUrl = `${process.env.WEBAPP_URL || 'https://pnptv.app'}/verify-email.html?token=${token}`;
    emailService.send({
      to: raw,
      subject: 'PNPtv – Verifica tu correo de recuperación',
      html: `
        <p>Hola ${sessionUser.firstName || sessionUser.username || 'miembro'},</p>
        <p>Agregaste este correo como recuperación para tu cuenta PNPtv. Confirma que es tuyo:</p>
        <p><a href="${verifyUrl}" style="background:#FF00CC;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;display:inline-block;margin:16px 0;">Verificar correo</a></p>
        <p>Este enlace expira en 24 horas. Si no realizaste esto, ignora este correo.</p>
      `,
    }).catch(err => logger.warn('[addRecoveryEmail] email send failed', { userId: sessionUser.id, error: err.message }));

    logger.info(`[addRecoveryEmail] user ${sessionUser.id} attached ${raw} (unverified)`);

    // Auto-claim any orphan checkout_payments that match the newly attached email.
    // Fire-and-forget: entitlement grant happens async; user gets response immediately.
    const { claimPendingCheckoutPayments } = require('../../../services/privyCheckoutService');
    claimPendingCheckoutPayments(sessionUser.id, raw).catch(err =>
      logger.warn('[addRecoveryEmail] checkout claim failed', { err: err.message })
    );

    return res.json({ success: true });
  } catch (err) {
    logger.error('[addRecoveryEmail]', { userId: sessionUser.id, error: err.message });
    return res.status(500).json({ error: 'Failed to save email. Please try again.' });
  }
};

// ── Google OAuth helpers ─────────────────────────────────────────────────────
const GOOGLE_ALLOWED_RETURN_HOSTS = new Set([
  'pnptv.app',
  'app.pnptv.app',
  'team.pnptv.app',
]);

function sanitizeReturnTo(url) {
  if (!url || typeof url !== 'string') return '/';
  if (url.startsWith('/') && !url.startsWith('//')) return url;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return '/';
    if (GOOGLE_ALLOWED_RETURN_HOSTS.has(parsed.hostname)) {
      // Allow query string — this is an internal subdomain
      return url;
    }
  } catch {
    // fall through
  }
  return '/';
}

function isExternalReturnTo(url) {
  if (!url || typeof url !== 'string') return false;
  if (url.startsWith('/')) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && GOOGLE_ALLOWED_RETURN_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * GET /api/webapp/auth/google/start
 */
const googleLoginStart = async (req, res) => {
  try {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const redirectUri = process.env.GOOGLE_REDIRECT_URI;
    if (!clientId || !redirectUri) {
      return res.status(500).json({ error: 'Google login not configured on this server' });
    }
    const state = crypto.randomBytes(16).toString('hex');
    req.session.googleOAuth = { state, redirectUri };
    if (req.query.returnTo) req.session.googleOAuthReturnTo = req.query.returnTo;
    await new Promise((resolve, reject) =>
      req.session.save(err => (err ? reject(err) : resolve()))
    );
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      access_type: 'offline',
      prompt: 'select_account',
    });
    return res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
  } catch (error) {
    logger.error('Google OAuth start error:', error);
    return res.status(500).json({ error: 'Failed to start Google authentication' });
  }
};

/**
 * GET /api/webapp/auth/google/callback
 */
const googleLoginCallback = async (req, res) => {
  try {
    const { code, state, error: gError } = req.query;
    if (gError || !code || !state) {
      return redirectToCanonicalAuthError(res);
    }
    const stored = req.session.googleOAuth;
    let stateOk = false;
    if (stored && typeof stored.state === 'string' && typeof state === 'string' && stored.state.length === state.length) {
      try { stateOk = crypto.timingSafeEqual(Buffer.from(stored.state), Buffer.from(state)); }
      catch { stateOk = false; }
    }
    if (!stateOk) {
      logger.warn('Google OAuth state mismatch or session expired');
      return redirectToCanonicalAuthError(res);
    }
    const returnTo = req.session.googleOAuthReturnTo || '/feed';
    delete req.session.googleOAuth;
    delete req.session.googleOAuthReturnTo;

    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    const redirectUri = stored.redirectUri || process.env.GOOGLE_REDIRECT_URI;

    // Exchange code for tokens
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }).toString(),
    });
    if (!tokenRes.ok) {
      const errBody = await tokenRes.text().catch(() => '');
      logger.error('Google token exchange failed', { status: tokenRes.status, body: errBody });
      return redirectToCanonicalAuthError(res);
    }
    const tokenData = await tokenRes.json();

    // Fetch user info
    const userInfoRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    if (!userInfoRes.ok) {
      logger.error('Google userinfo fetch failed', { status: userInfoRes.status });
      return redirectToCanonicalAuthError(res);
    }
    const googleUser = await userInfoRes.json();
    const googleEmail = (googleUser.email || '').toLowerCase().trim();
    const googleId = googleUser.sub;
    if (!googleEmail || !googleId) {
      logger.warn('Google OAuth: missing email or sub in userinfo', { googleUser });
      return redirectToCanonicalAuthError(res);
    }
    logger.info('Google OAuth: userinfo received', { email: googleEmail, googleId, ip: req.ip });

    // 1. Find by google_id
    let userRow = null;
    const byGoogleId = await query(
      'SELECT * FROM users WHERE google_id = $1 LIMIT 1',
      [googleId]
    ).catch(() => ({ rows: [] }));
    if (byGoogleId.rows[0]) {
      userRow = byGoogleId.rows[0];
    }

    // 2. Find by email — link google_id only if safe (no prior login OR email already verified)
    if (!userRow) {
      const byEmail = await query(
        'SELECT * FROM users WHERE lower(email) = $1 LIMIT 1',
        [googleEmail]
      ).catch(() => ({ rows: [] }));
      if (byEmail.rows[0]) {
        const candidate = byEmail.rows[0];
        // Only auto-link if:
        //   a) email is already verified on that account, OR
        //   b) the account has never logged in (newly created, no session history)
        // This prevents an attacker from claiming a Telegram user's account by
        // creating a Google account with the same email.
        const safeToLink = candidate.email_verified || !candidate.last_login_at;
        if (safeToLink) {
          userRow = candidate;
          // Mark email_verified=true since Google just verified it. Required by
          // the orphan-payment claim gate (verified-email ownership).
          const emailVerified = googleUser.email_verified === true;
          query(
            `UPDATE users SET google_id = $1, email_verified = GREATEST(email_verified::int, $2::int)::boolean,
                              updated_at = NOW() WHERE id = $3`,
            [googleId, emailVerified ? 1 : 0, candidate.id]
          ).catch(() => {});
          if (emailVerified) candidate.email_verified = true;
        } else {
          // Email exists but it's not safe to auto-link (prior logins, unverified).
          // Cannot create a new account with the same email (unique constraint).
          // Return a clear error so the user logs in via their original method.
          logger.warn('Google OAuth: email already exists, unsafe to link', { email: googleEmail });
          return res.redirect(`https://pnptv.app/login?error=email_exists`);
        }
      }
    }

    // 3. Create new user
    if (!userRow) {
      // Explicit IP ban only — Google verifies email/phone so skip the per-IP registration cap
      const googleIp = req.ip || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || '';
      if (googleIp) {
        const explicitBan = await query(
          `SELECT 1 FROM platform_bans WHERE is_active = true AND $1 = ANY(known_ips) LIMIT 1`,
          [googleIp.replace(/^::ffff:/, '')]
        ).catch(() => null);
        if (explicitBan?.rows?.length > 0) {
          logger.warn('Google OAuth: explicit IP ban', { ip: googleIp });
          return redirectToCanonicalAuthError(res);
        }
      }

      const firstName = (googleUser.given_name || googleUser.name?.split(' ')[0] || 'User').slice(0, 100);
      const username = `G${Date.now().toString(36).toUpperCase()}`;
      // Google verified the email → persist email_verified=true so the user can
      // immediately claim orphan checkout payments made before signup.
      const emailVerified = googleUser.email_verified === true;
      const created = await query(
        `INSERT INTO users (id, email, first_name, google_id, username, tier, email_verified, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'free', $5, NOW(), NOW())
         RETURNING *`,
        [googleEmail, firstName, googleId, username, emailVerified]
      );
      userRow = created.rows[0];
      logger.info('Google OAuth: new user created', { userId: userRow.id, email: googleEmail, emailVerified });
    }

    if (!userRow) {
      logger.error('Google OAuth: failed to find or create user');
      return redirectToCanonicalAuthError(res);
    }

    // Build session using the shared helper for consistency
    const googleSessionData = buildSession(userRow, { last_login_method: 'google' });
    await new Promise((resolve, reject) =>
      req.session.regenerate(err => (err ? reject(err) : resolve()))
    );
    req.session.user = googleSessionData;
    await new Promise((resolve, reject) =>
      req.session.save(err => (err ? reject(err) : resolve()))
    );

    // Update last login — fire-and-forget
    query(
      `UPDATE users SET last_login_at = NOW(), last_login_method = 'google', updated_at = NOW() WHERE id = $1`,
      [userRow.id]
    ).catch(() => {});

    // Claim any orphan checkout payments made before this login. Await + surface
    // the result so the frontend can show a "we found your payment" banner.
    // Slack on error so humans can intervene if a user walks past their own paid access.
    if (userRow.email) {
      try {
        const { claimPendingCheckoutPayments: claimForGoogle } = require('../../../services/privyCheckoutService');
        const claimResult = await claimForGoogle(String(userRow.id), userRow.email);
        if (claimResult?.claimed?.length) {
          req.session.user.recentClaims = claimResult.claimed;
          await new Promise(resolve => req.session.save(() => resolve()));
          logger.info('[google-auth] orphan payments claimed', {
            userId: userRow.id, count: claimResult.claimed.length,
          });
        }
      } catch (err) {
        logger.error('[google-auth] claim failed', { userId: userRow.id, error: err.message });
        try {
          const slackOps = require('../../../services/slackOpsService');
          await slackOps.notifyPaymentFailed({
            orderId: `google-claim-${userRow.id}`,
            userId: userRow.id,
            username: userRow.username,
            reason: `Orphan claim threw during Google login: ${err.message}`,
            provider: 'privy-checkout',
          });
        } catch { /* slack best-effort */ }
      }
    }

    // Provision Matrix, default follows, etc.
    provisionAllServices(userRow);

    logger.info('Google OAuth login success', { userId: userRow.id });

    // Route through post-login flow so email-less users get the add-email step.
    // Exception: if the original returnTo is an external subdomain (e.g. team.pnptv.app),
    // redirect there directly — the session cookie is .pnptv.app-scoped so it carries over.
    if (isExternalReturnTo(returnTo)) {
      return res.redirect(returnTo);
    }
    const addEmailFlag = userRow.email ? '' : '&add_email=1';
    return res.redirect(`https://pnptv.app/login?post_login=google${addEmailFlag}&returnTo=${encodeURIComponent(sanitizeReturnTo(returnTo))}`);
  } catch (error) {
    logger.error('Google OAuth callback error:', error);
    return redirectToCanonicalAuthError(res);
  }
};

module.exports = {
  telegramStart,
  telegramCallback,
  telegramLogin,
  telegramGenerateToken,
  telegramCheckToken,
  telegramConfirmLogin,
  magicLinkStart,
  magicLinkVerify,
  magicLinkConfirm,
  browserHandoffStart,
  browserHandoffVerify,
  browserHandoffConfirm,
  passkeyBegin,
  passkeyFinish,
  passkeyRegisterBegin,
  passkeyRegisterFinish,
  passkeyListDevices,
  passkeyDeleteDevice,
  telegramWidgetAuth,
  emailRegister,
  emailLogin,
  oidcTokenExchange,
  verifyEmail,
  resendVerification,
  xLoginStart,
  xLoginCallback,
  googleLoginStart,
  googleLoginCallback,
  unlinkX,
  authStatus,
  logout,
  getProfile,
  updateProfile,
  addRecoveryEmail,
  linkTelegram,
  unlinkTelegram,
  forgotPassword,
  resetPassword,
  getMastodonFeed,
  uploadAvatar,
  uploadCover,
  deleteAvatar,
  deleteCover,
  uploadEventCover,
  getXAutoPostSettings,
  updateXAutoPostSettings,
};

// placed after exports object — hoisted by module eval order is fine
async function uploadEventCover(req, res) {
  const user = req.session?.user;
  if (!user) return res.status(401).json({ error: 'Not authenticated' });
  if (!req.file) return res.status(400).json({ error: 'No file provided' });

  try {
    const { buffer } = req.file;
    const ALLOWED = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
    const detected = await FileType.fromBuffer(buffer);
    if (!detected?.mime || !ALLOWED.has(detected.mime)) {
      return res.status(400).json({ error: 'Only image files are allowed' });
    }

    const filename = `event-${user.id}-${Date.now()}.webp`;
    const uploadDir = path.join(__dirname, '../../../../../public/uploads/events');
    const filePath = path.join(uploadDir, filename);
    const url = `/uploads/events/${filename}`;

    await fs.mkdir(uploadDir, { recursive: true });
    await sharp(buffer, { failOn: 'none' })
      .rotate()
      .withMetadata(false)
      .resize(1200, 630, { fit: 'cover', position: 'center' })
      .webp({ quality: 80 })
      .toFile(filePath);

    return res.json({ success: true, url });
  } catch (err) {
    logger.error('uploadEventCover error', { userId: user.id, err: err.message });
    return res.status(500).json({ error: 'Upload failed' });
  }
}
