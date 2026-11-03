'use strict';

const { query, invalidateCacheForTables } = require('../config/postgres');
const { getRedis } = require('../config/redis');
const logger = require('../utils/logger');

// Cache TTL: 2 minutes for entitlement checks
const ENTITLEMENT_CACHE_TTL = 120;

// Super-god user IDs — hardcoded ops accounts that bypass every access gate
// AND whose actions never affect creator/platform metrics (no follow persist,
// no like persist, no view-count increment, no live/hangout headcount).
// Extend at runtime via SUPER_GOD_IDS env var (comma-separated).
// 8552451957 = Carlos (@pnptv), platform owner + superadmin — was blocked by
// hasResourceAccess (exclusive/prime content) and dmService (creator DM policy)
// despite being superadmin in users.role, because those gates only bypass on
// super-god. Adding him here also stops his browsing from inflating creator
// metrics (follows, likes, view counts, live/hangout headcount).
const HARDCODED_SUPER_GOD_IDS = new Set(['8599671840', '8552451957', '8f5f4dd1-7bdb-4571-b026-e09d91113c91']);

// PRIME co-founders (Santino + Lex). Their profile exclusive posts unlock via
// PRIME entitlement — regular creators require a per-creator subscription.
// Kept in sync with the frontend PRIME_UPSELL_CREATOR_IDS allowlist.
const PRIME_COFOUNDER_IDS = new Set([
  '8599671840',   // SantinoFurioso (Santino primary)
  '8552451957',   // pnptv (Santino admin alt, superadmin)
  '8f5f4dd1-7bdb-4571-b026-e09d91113c91', // PNPLatinoBoy (Lex) — reactivated 2026-08-09 with new UUID identity
]);
function isPrimeCoFounder(userId) {
  return !!userId && PRIME_COFOUNDER_IDS.has(String(userId));
}
const ENV_SUPER_GOD_IDS = new Set(
  (process.env.SUPER_GOD_IDS || '')
    .split(',').map(s => s.trim()).filter(Boolean)
);

// Per-user runtime disable set. When a user toggles GOD MODE off, we remove
// them from active super-god behavior WITHOUT losing eligibility — they can
// re-enable at any time from the same UI badge.
// Redis is the source of truth (key = `supergod:disabled:{userId}` = '1');
// the in-memory Set is a hot cache warmed at boot and kept in sync by the
// toggle endpoint (single Node process → no pub/sub needed).
const DISABLED_SUPER_GODS = new Set();
let _disabledWarmed = false;

async function _warmDisabledSet() {
  if (_disabledWarmed) return;
  _disabledWarmed = true;
  try {
    const redis = getRedis();
    // ioredis SCAN honors keyPrefix on the returned keys but not on the MATCH
    // pattern (same quirk noted in invalidateCache). We iterate SCAN over the
    // prefixed pattern that Redis will actually see.
    const prefix = redis.options?.keyPrefix || '';
    const stream = redis.scanStream({ match: `${prefix}supergod:disabled:*`, count: 100 });
    stream.on('data', (keys) => {
      for (const rawKey of keys) {
        const key = prefix && rawKey.startsWith(prefix) ? rawKey.slice(prefix.length) : rawKey;
        const id = key.replace(/^supergod:disabled:/, '');
        if (id) DISABLED_SUPER_GODS.add(id);
      }
    });
    stream.on('end', () => {
      logger.info('super-god disabled set warmed', { count: DISABLED_SUPER_GODS.size });
    });
    stream.on('error', (err) => {
      logger.warn('super-god disabled set warmup error', { error: err.message });
    });
  } catch (err) {
    logger.warn('super-god disabled set warmup failed', { error: err.message });
  }
}
// Fire-and-forget on module load. Any brief window before warmup completes
// just means a disabled super-god is briefly still active — worst case a
// couple of gates pass; converges within milliseconds.
_warmDisabledSet();

class EntitlementAccessService {

  /**
   * Is `userId` in the super-god allowlist (hardcoded or env), regardless of
   * whether they've toggled the mode off? Used by the toggle endpoint to
   * authorize a user to control their own state, and by the frontend to
   * decide whether to render the badge at all (even in the OFF state).
   *
   * @param {string|number} userId
   * @returns {boolean}
   */
  static isSuperGodEligible(userId) {
    if (!userId) return false;
    const id = String(userId);
    return HARDCODED_SUPER_GOD_IDS.has(id) || ENV_SUPER_GOD_IDS.has(id);
  }

  /**
   * Is the super-god user currently ACTIVE (eligible AND not disabled)?
   * All gate/metric bypass code paths call this. When a user turns GOD MODE
   * off, this returns false and they behave exactly like a normal user.
   *
   * @param {string|number} userId
   * @returns {boolean}
   */
  static isSuperGod(userId) {
    if (!userId) return false;
    const id = String(userId);
    if (!(HARDCODED_SUPER_GOD_IDS.has(id) || ENV_SUPER_GOD_IDS.has(id))) return false;
    return !DISABLED_SUPER_GODS.has(id);
  }

  /**
   * Read-only accessor: has this eligible user turned GOD MODE off?
   * @param {string|number} userId
   * @returns {boolean}
   */
  static isSuperGodDisabled(userId) {
    if (!userId) return false;
    return DISABLED_SUPER_GODS.has(String(userId));
  }

  /**
   * Should this user be treated as admin RIGHT NOW?
   *
   * True when the user's role is 'admin' or 'superadmin' AND they haven't
   * toggled God Mode off. A super-god who flips their badge to OFF wants to
   * see the site as a normal user does — that intent covers admin bypasses
   * too, not just entitlement/metric bypasses. Non-eligible admins are
   * unaffected (they can't toggle).
   *
   * All role-based admin bypasses should call this instead of raw
   * `role === 'admin' || role === 'superadmin'` checks.
   *
   * @param {{id?: string|number, role?: string}|null|undefined} user
   * @returns {boolean}
   */
  static isEffectivelyAdmin(user) {
    if (!user) return false;
    const role = (user.role || '').toLowerCase();
    if (role !== 'admin' && role !== 'superadmin') return false;
    // Eligible super-god with God Mode off → downgrade for this request.
    if (user.id && EntitlementAccessService.isSuperGodEligible(user.id)
        && EntitlementAccessService.isSuperGodDisabled(user.id)) {
      return false;
    }
    return true;
  }

  /**
   * Toggle GOD MODE for a super-god user. Persists to Redis + updates the
   * in-memory Set atomically. Callers MUST verify eligibility first — this
   * method does not re-check because ineligible IDs would still write junk
   * Redis keys.
   *
   * @param {string|number} userId
   * @param {boolean} enabled - true = restore super-god behavior, false = disable
   * @returns {Promise<{enabled: boolean}>}
   */
  static async setSuperGodEnabled(userId, enabled) {
    const id = String(userId);
    const redis = getRedis();
    const key = `supergod:disabled:${id}`;
    if (enabled) {
      DISABLED_SUPER_GODS.delete(id);
      await redis.del(key).catch(() => {});
    } else {
      DISABLED_SUPER_GODS.add(id);
      await redis.set(key, '1').catch(() => {});
    }
    return { enabled };
  }

  /**
   * Check if user has a specific active entitlement.
   * Uses Redis cache to avoid DB hits on every request.
   *
   * @param {string|number} userId
   * @param {string} addOnId - e.g. 'prime', 'pnp-member', 'creator-subscription', 'private-calls'
   * @param {Object} [opts]
   * @param {string|null} [opts.creatorId] - required for creator-subscription checks
   * @returns {Promise<boolean>}
   */
  static async hasEntitlement(userId, addOnId, { creatorId = null } = {}) {
    if (!userId || !addOnId) return false;
    // Super-god bypass — every entitlement check is a pass.
    if (EntitlementAccessService.isSuperGod(userId)) return true;
    try {
      const redis = getRedis();
      const cacheKey = `ent:${userId}:${addOnId}${creatorId ? `:${creatorId}` : ''}`;
      const cached = await redis.get(cacheKey);
      if (cached !== null) return cached === '1';

      // cache: false — this function has its own Redis cache layer; the postgres
      // queryCache would only add stale-read risk on top of it.
      const { rows } = await query(`
        SELECT 1 FROM user_entitlements
        WHERE user_id = $1
          AND add_on_id = $2
          AND ($3::text IS NULL OR creator_id = $3)
          AND is_consumed = false
          AND (is_lifetime = true OR (expires_at IS NOT NULL AND expires_at > NOW()))
        LIMIT 1
      `, [String(userId), addOnId, creatorId ?? null], { cache: false });

      const has = rows.length > 0;
      // Pipeline: set the value + register scoped keys in a tracking set so
      // invalidateCache can DEL them even after the DB rows are gone.
      if (typeof redis.pipeline === 'function') {
        const pipeline = redis.pipeline();
        pipeline.set(cacheKey, has ? '1' : '0', 'EX', ENTITLEMENT_CACHE_TTL);
        if (creatorId) {
          const scopeTrackerKey = `ent_scopes:${userId}`;
          pipeline.sadd(scopeTrackerKey, cacheKey);
          pipeline.expire(scopeTrackerKey, ENTITLEMENT_CACHE_TTL + 60);
        }
        await pipeline.exec();
      } else {
        if (typeof redis.set === 'function') await redis.set(cacheKey, has ? '1' : '0', 'EX', ENTITLEMENT_CACHE_TTL);
        if (creatorId) {
          const scopeTrackerKey = `ent_scopes:${userId}`;
          if (typeof redis.sadd === 'function') await redis.sadd(scopeTrackerKey, cacheKey);
          if (typeof redis.expire === 'function') await redis.expire(scopeTrackerKey, ENTITLEMENT_CACHE_TTL + 60);
        }
      }
      return has;
    } catch (err) {
      logger.error('EntitlementAccessService.hasEntitlement failed', { userId, addOnId, error: err.message });
      return false;
    }
  }

  /**
   * Check if user has an active PRIME entitlement granted by a "qualifying" plan —
   * i.e. lifetime OR duration_days >= 30. Trials (prime-trial-3d, week-trial-pass,
   * prime-week-pass-7d) do NOT qualify. Entitlements with source_plan_id IS NULL
   * (admin grants / gifts) are grandfathered as qualifying.
   *
   * Used to gate access to Santino's Subscribers hangout (see paymentService.js:19).
   *
   * @param {string|number} userId
   * @returns {Promise<boolean>}
   */
  static async hasQualifyingPrimeEntitlement(userId) {
    if (!userId) return false;
    try {
      const { rows } = await query(`
        SELECT 1
        FROM user_entitlements ue
        LEFT JOIN plans p ON p.id = ue.source_plan_id
        WHERE ue.user_id = $1
          AND ue.add_on_id = 'prime'
          AND ue.is_consumed = false
          AND (ue.is_lifetime = true OR (ue.expires_at IS NOT NULL AND ue.expires_at > NOW()))
          AND (
            ue.source_plan_id IS NULL
            OR p.is_lifetime = true
            OR p.duration_days >= 30
          )
        LIMIT 1
      `, [String(userId)], { cache: false });
      return rows.length > 0;
    } catch (err) {
      logger.error('EntitlementAccessService.hasQualifyingPrimeEntitlement failed', { userId, error: err.message });
      return false;
    }
  }

  /**
   * Get ALL active entitlements for a user. Returns array of entitlement objects.
   *
   * @param {string|number} userId
   * @returns {Promise<Array>}
   */
  static async getUserEntitlements(userId) {
    if (!userId) return [];
    try {
      const { rows } = await query(`
        SELECT ue.*, a.name AS add_on_name, a.add_on_type
        FROM user_entitlements ue
        JOIN add_ons a ON a.id = ue.add_on_id
        WHERE ue.user_id = $1
          AND ue.is_consumed = false
          AND (ue.is_lifetime = true OR (ue.expires_at IS NOT NULL AND ue.expires_at > NOW()))
        ORDER BY ue.add_on_id
      `, [String(userId)]);
      return rows;
    } catch (err) {
      logger.error('EntitlementAccessService.getUserEntitlements failed', { userId, error: err.message });
      return [];
    }
  }

  /**
   * Compute display label from active entitlements: PRIME / BASIC / FREE
   *
   * Rules:
   *   Has 'prime' entitlement      → PRIME  (marketing badge)
   *   Has 'pnp-member' only        → BASIC
   *   Has nothing active            → FREE
   *
   * This replaces the old users.tier for display and access-gating purposes.
   *
   * @param {string|number} userId
   * @returns {Promise<'PRIME'|'BASIC'|'FREE'>}
   */
  static async getUserLabel(userId) {
    if (!userId) return 'FREE';
    try {
      const redis = getRedis();
      const cacheKey = `user_label:${userId}`;
      const cached = await redis.get(cacheKey);
      if (cached) return cached;

      const hasPrime = await this.hasEntitlement(userId, 'prime');
      if (hasPrime) {
        await redis.set(cacheKey, 'PRIME', 'EX', ENTITLEMENT_CACHE_TTL);
        return 'PRIME';
      }

      const hasMember = await this.hasEntitlement(userId, 'pnp-member');
      if (hasMember) {
        await redis.set(cacheKey, 'BASIC', 'EX', ENTITLEMENT_CACHE_TTL);
        return 'BASIC';
      }

      await redis.set(cacheKey, 'FREE', 'EX', ENTITLEMENT_CACHE_TTL);
      return 'FREE';
    } catch (err) {
      logger.error('EntitlementAccessService.getUserLabel failed', { userId, error: err.message });
      return 'FREE';
    }
  }

  /**
   * Invalidate all entitlement caches for a user.
   * Must be called after granting or revoking entitlements.
   *
   * @param {string|number} userId
   * @returns {Promise<void>}
   */
  static async invalidateCache(userId) {
    if (!userId) return;
    try {
      const redis = getRedis();
      // ioredis applies `keyPrefix` to GET/SET/DEL but NOT to SCAN's MATCH pattern,
      // so SCAN('ent:{userId}:*') finds nothing (keys live under 'pnptv:ent:{userId}:*').
      // Fix: explicitly delete all known global key patterns via DEL (which applies the
      // prefix correctly), plus any scoped keys found in the DB.
      const ADD_ON_IDS = ['prime', 'pnp-member', 'channel-access', 'hangout-access', 'creator-subscription', 'pnp-col', 'private-calls'];
      const keysToDelete = [
        ...ADD_ON_IDS.map(id => `ent:${userId}:${id}`),
        `user_label:${userId}`,
        `tier_check:${userId}`,
        `ban:${userId}`,
      ];

      // Also clear scoped entitlement keys (ent:{userId}:{addOnId}:{creatorId}).
      // hasEntitlement registers every scoped key it writes into a Redis Set
      // (ent_scopes:{userId}) so we can DEL them here even after the DB rows are gone.
      try {
        const scopeTrackerKey = `ent_scopes:${userId}`;
        const scopedKeys = await redis.smembers(scopeTrackerKey);
        if (scopedKeys.length > 0) {
          keysToDelete.push(...scopedKeys);
        }
        keysToDelete.push(scopeTrackerKey);
      } catch (_sErr) { /* non-fatal */ }

      if (typeof redis.pipeline === 'function') {
        const pipeline = redis.pipeline();
        keysToDelete.forEach(k => pipeline.del(k));
        await pipeline.exec();
      } else {
        if (typeof redis.del === 'function') {
          await Promise.all(keysToDelete.map(k => redis.del(k).catch(() => {})));
        }
      }

      // postgres.js queryCache caches SELECTs for 120s. Transaction-based mutations
      // (getClient()) bypass the per-table invalidation logic. Flush affected tables
      // so stale reads can't survive a grant/revoke within the same process lifetime.
      // Targeted (not global) so bulk payment processing doesn't evict unrelated entries.
      invalidateCacheForTables(['user_entitlements', 'users']);
      logger.debug('EntitlementAccessService.invalidateCache: cleared keys', { userId, count: keysToDelete.length });
    } catch (err) {
      logger.error('EntitlementAccessService.invalidateCache failed', { userId, error: err.message });
    }
  }

  /**
   * Check if a user is platform-banned.
   * Separate from entitlements — bans are stored on users.tier = 'banned'.
   *
   * @param {string|number} userId
   * @returns {Promise<boolean>}
   */
  static async isBanned(userId) {
    if (!userId) return false;
    const cacheKey = `ban:${userId}`;
    try {
      const redis = getRedis();
      const cached = await redis.get(cacheKey);
      if (cached !== null) return cached === '1';

      const { rows } = await query(
        `SELECT 1 FROM users WHERE id = $1 AND tier = 'banned' LIMIT 1`,
        [String(userId)]
      );
      const banned = rows.length > 0;
      // Fail-open on Redis set errors — we already have the DB answer.
      await redis.set(cacheKey, banned ? '1' : '0', 'EX', ENTITLEMENT_CACHE_TTL).catch(() => {});
      return banned;
    } catch (err) {
      logger.error('EntitlementAccessService.isBanned failed', { userId, error: err.message });
      return false;
    }
  }

  /**
   * Derive the backward-compatible display tier string from a user label.
   * Used to keep users.tier in sync for admin views after entitlements change.
   *
   * PRIME → 'PRIME'
   * BASIC → 'member'
   * FREE  → 'free'
   *
   * @param {'PRIME'|'BASIC'|'FREE'} label
   * @returns {'PRIME'|'member'|'free'}
   */
  static labelToDisplayTier(label) {
    if (label === 'PRIME') return 'PRIME';
    if (label === 'BASIC') return 'member';
    return 'free';
  }

  /**
   * Recompute users.tier from active entitlements and persist it.
   * Single source of truth for the badge that appears next to a user's name
   * (PRIME / BASIC / FREE). Call this after every grant, revoke, or expiry.
   *
   * Rules:
   *   active 'prime' entitlement      → tier = 'PRIME'
   *   active 'pnp-member' only        → tier = 'member'
   *   neither                          → tier = 'free'
   *
   * Banned users (tier='banned') are left untouched. Tier downgrades on
   * 'free' are skipped if the user already has a stronger explicit tier
   * (e.g. 'creator') that we don't manage here.
   *
   * Idempotent. Invalidates the user_label Redis cache so the change is
   * visible on the next profile load.
   *
   * @param {string|number} userId
   * @returns {Promise<'PRIME'|'member'|'free'|null>} the tier written, or null on failure
   */
  static async recomputeUserTier(userId) {
    if (!userId) return null;
    try {
      // cache: false — tier computation must always read live DB state.
      // The postgres queryCache can serve a stale result (e.g. prime was active
      // at cache-write time but has since expired), causing phantom PRIME tiers.
      const { rows: addOnRows } = await query(
        `SELECT add_on_id FROM user_entitlements
           WHERE user_id = $1
             AND is_consumed = false
             AND (is_lifetime = true OR (expires_at IS NOT NULL AND expires_at > NOW()))`,
        [String(userId)],
        { cache: false }
      );
      const active = new Set(addOnRows.map((r) => r.add_on_id));
      const tier = active.has('prime') ? 'PRIME'
        : active.has('pnp-member') ? 'member'
        : 'free';

      // Don't touch banned users — bans are a separate axis.
      // Don't downgrade 'creator' tier (managed by creatorService).
      // tier+subscription_status are coupled by chk_tier_status_consistency:
      //   PRIME/member ⇔ subscription_status='active'
      //   free         ⇔ subscription_status IN ('free','churned')
      // We update both atomically so the constraint is always satisfied.
      //
      // This is a system reconciliation — set pnptv.superadmin_bypass so the
      // lifetime-entitlement protection trigger doesn't block a legitimate
      // tier sync (tier always reflects the entitlement table here).
      const { getClient } = require('../config/postgres');
      const client = await getClient();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL pnptv.superadmin_bypass = 'true'");
        await client.query(
          `UPDATE users
             SET tier = $2,
                 subscription_status = CASE
                   WHEN $2 = 'free' AND subscription_status IN ('free','churned') THEN subscription_status
                   WHEN $2 = 'free' THEN 'churned'
                   ELSE 'active'
                 END,
                 updated_at = NOW()
             WHERE id = $1
               AND tier IS DISTINCT FROM 'banned'
               AND ($2 <> 'free' OR tier NOT IN ('creator','model','admin'))`,
          [String(userId), tier]
        );
        await client.query('COMMIT');
      } catch (txErr) {
        await client.query('ROLLBACK').catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }

      // Invalidate label cache so the badge updates on next read
      try {
        const redis = getRedis();
        await redis.del(`user_label:${userId}`);
      } catch (cacheErr) {
        // Non-fatal — TTL will eventually clear the stale value
        logger.debug('recomputeUserTier: cache invalidate failed', { userId, error: cacheErr.message });
      }

      return tier;
    } catch (err) {
      logger.error('EntitlementAccessService.recomputeUserTier failed', { userId, error: err.message });
      return null;
    }
  }

  /**
   * Express middleware factory: require a specific active entitlement to access a route.
   * This is the canonical replacement for the old requireTier() middleware.
   *
   * Behavior:
   *   - 401 if not authenticated
   *   - Admins (role = 'admin' | 'superadmin') always bypass
   *   - 403 with structured error if banned
   *   - 403 with upgrade URL if entitlement is missing
   *   - next() if the user holds the required entitlement
   *
   * Usage:
   *   app.get('/route', EntitlementAccessService.requireEntitlement('pnp-member'), handler)
   *   app.get('/prime', EntitlementAccessService.requireEntitlement('prime'), handler)
   *
   * @param {string} addOnId - The add-on ID to require (e.g. 'prime', 'pnp-member')
   * @returns {import('express').RequestHandler}
   */
  static requireEntitlement(addOnId) {
    return async (req, res, next) => {
      const user = req.session?.user;
      if (!user?.id) {
        return res.status(401).json({ success: false, error: 'Authentication required' });
      }

      // Admins bypass all entitlement gates (unless they've toggled God Mode off)
      if (EntitlementAccessService.isEffectivelyAdmin(user)) return next();
      if (EntitlementAccessService.isSuperGod(user.id)) return next();

      // Check ban status before anything else
      const banned = await EntitlementAccessService.isBanned(user.id);
      if (banned) {
        return res.status(403).json({ success: false, error: 'Account suspended', code: 'ACCOUNT_SUSPENDED' });
      }

      const has = await EntitlementAccessService.hasEntitlement(user.id, addOnId);
      if (!has) {
        const isPrimeGate = addOnId === 'prime';
        const label = isPrimeGate ? 'PRIME' : 'BASIC';
        const code = isPrimeGate ? 'PRIME_REQUIRED' : 'MEMBER_REQUIRED';
        return res.status(403).json({
          success: false,
          error: `${label} subscription required`,
          code,
          upgradeUrl: '/subscribe',
        });
      }

      return next();
    };
  }

  // ───────────────────────────────────────────────────────────────────────
  // Scoped (per-resource) access
  //
  // hasResourceAccess(userId, kind, resourceId) is the single entry point for
  // deciding whether a user can use a specific channel, hangout, or creator.
  //
  // Tier model:
  //   FREE   = no membership entitlement.
  //   BASIC  = has 'pnp-member' entitlement.
  //   PRIME  = has 'prime' entitlement (also unlocks the single PRIME channel).
  //
  // Rules:
  //   - The PRIME channel (access_type='prime') requires the 'prime' entitlement.
  //   - Paid channels and paid hangouts are monthly subscriptions — only BASIC
  //     and PRIME members can subscribe; FREE users must upgrade first.
  //   - Free channels are open to everyone; free hangouts require pnp-member.
  //   - PRIME alone does NOT unlock paid channels/hangouts — the user must still
  //     purchase the per-resource scoped subscription (channel-access /
  //     hangout-access).
  //
  // Resolution ladder (first match wins):
  //   1. banned → deny
  //   2. resource not found → deny
  //   3. direct scope match (channel-access:id, hangout-access:id, creator-subscription:id)
  //   4. kind/access_type specific rules (free / prime / paid / subscription)
  //   5. free-community fallback (require pnp-member)
  // ───────────────────────────────────────────────────────────────────────

  /**
   * Load a resource row (channel / hangout / creator) given its kind + id.
   * Returns a normalized object with access_type + creator_id where relevant.
   *
   * @param {'channel'|'hangout'|'creator'} kind
   * @param {string} resourceId
   * @returns {Promise<object|null>}
   */
  static async _loadResource(kind, resourceId) {
    if (!kind || !resourceId) return null;
    try {
      if (kind === 'channel') {
        const { rows } = await query(
          `SELECT id, creator_id, access_type, price_usd, hangout_group_id, name, cover_image_url, is_system
             FROM creator_channels
             WHERE id = $1 LIMIT 1`,
          [String(resourceId)]
        );
        return rows[0] || null;
      }
      if (kind === 'hangout') {
        const { rows } = await query(
          `SELECT id, creator_id, is_paid, price_usd, channel_id, name, parent_group_id, is_public, is_main
             FROM hangout_groups
             WHERE id = $1 LIMIT 1`,
          [String(resourceId)]
        );
        return rows[0] || null;
      }
      if (kind === 'creator') {
        const { rows } = await query(
          `SELECT id FROM users WHERE id = $1 LIMIT 1`,
          [String(resourceId)]
        );
        return rows[0] || null;
      }
    } catch (err) {
      logger.error('EntitlementAccessService._loadResource failed', {
        kind, resourceId, error: err.message,
      });
    }
    return null;
  }

  /**
   * Check whether a user has access to a specific resource.
   * Returns a structured decision object the caller can turn into JSON / 403.
   *
   * @param {string|number} userId
   * @param {'channel'|'hangout'|'creator'} kind
   * @param {string} resourceId
   * @returns {Promise<{allowed: boolean, reason: string, scoped?: boolean,
   *                    accessType?: string, creatorId?: string, priceUsd?: number,
   *                    code?: string}>}
   */
  static async hasResourceAccess(userId, kind, resourceId) {
    if (!userId) {
      return { allowed: false, reason: 'unauthenticated', code: 'AUTH_REQUIRED' };
    }
    // Super-god bypass — allow everything, no DB round-trip.
    if (EntitlementAccessService.isSuperGod(userId)) {
      return { allowed: true, reason: 'super_god' };
    }

    // isBanned is Redis-cached (120s TTL), so in steady state the cold DB
    // path runs at most once per user per 2 minutes. We keep this sequential
    // rather than wrapping in Promise.all because the mock query queue in
    // tests depends on deterministic call order and the cache already
    // removes the hot-path DB round trip.
    if (await EntitlementAccessService.isBanned(userId)) {
      return { allowed: false, reason: 'banned', code: 'ACCOUNT_SUSPENDED' };
    }

    const resource = await EntitlementAccessService._loadResource(kind, resourceId);
    if (!resource) {
      return { allowed: false, reason: 'not_found', code: 'NOT_FOUND' };
    }

    // Owner bypass — creators always access their own resources.
    // For hangout/channel: resource.creator_id is the owner.
    // For creator profile: resource.id is the user themselves.
    const resourceOwner = resource.creator_id != null ? String(resource.creator_id) : null;
    const selfOwned = kind === 'creator' ? String(resource.id) === String(userId) : resourceOwner === String(userId);
    if (selfOwned) {
      return { allowed: true, reason: 'resource_owner' };
    }

    // 3. direct scope match — highest priority because it's what the user paid for
    if (kind === 'channel') {
      if (await EntitlementAccessService.hasEntitlement(userId, 'channel-access', { creatorId: String(resource.id) })) {
        return { allowed: true, reason: 'scoped_channel_access', scoped: true };
      }
      // Subscription channels also accept creator-subscription entitlements
      // (granted when a user subscribes to a creator's subscription plan via any provider).
      if (resource.access_type === 'subscription') {
        const creatorId = resource.creator_id ? String(resource.creator_id) : String(resource.id);
        if (await EntitlementAccessService.hasEntitlement(userId, 'creator-subscription', { creatorId })) {
          return { allowed: true, reason: 'creator_subscriber', scoped: true };
        }
      }
      if (resource.access_type === 'paid') {
        const creatorId = resource.creator_id ? String(resource.creator_id) : String(resource.id);
        if (await EntitlementAccessService.hasEntitlement(userId, 'creator-subscription', { creatorId })) {
          return { allowed: true, reason: 'phase1_bundle_via_creator_sub', scoped: true };
        }
      }
    }
    if (kind === 'hangout') {
      // Standalone paid hangout
      if (await EntitlementAccessService.hasEntitlement(userId, 'hangout-access', { creatorId: String(resource.id) })) {
        return { allowed: true, reason: 'scoped_hangout_access', scoped: true };
      }
      // If the hangout is linked to a channel, a paid channel-access on that channel grants it.
      if (resource.channel_id) {
        if (await EntitlementAccessService.hasEntitlement(userId, 'channel-access', { creatorId: String(resource.channel_id) })) {
          return { allowed: true, reason: 'scoped_via_channel', scoped: true };
        }
      }
      // Existing membership grandfather: for FREE community hangouts only —
      // neither is_paid nor channel-linked. Preserves pre-refactor behavior
      // where joining a free hangout gave permanent chat access until the
      // user left, regardless of tier. Paid / channel-linked hangouts are
      // intentionally NOT grandfathered: when the scoped entitlement
      // (hangout-access or channel-access) expires, access is lost even if a
      // hangout_group_members row persists.
      if (!resource.is_paid && !resource.channel_id) {
        try {
          // Check membership in this group OR its parent group (for topic sub-groups)
          const groupIds = [String(resource.id)];
          if (resource.parent_group_id) groupIds.push(String(resource.parent_group_id));
          const membership = await query(
            `SELECT 1 FROM hangout_group_members
               WHERE group_id = ANY($1::int[]) AND user_id = $2
                 AND (is_banned = false OR is_banned IS NULL)
               LIMIT 1`,
            [groupIds, String(userId)]
          );
          if (membership.rows.length > 0) {
            return { allowed: true, reason: 'existing_member' };
          }
          // Public free hangouts: auto-join on first access instead of 403ing.
          // Mirrors ensureMainGroupMembership but runs in the middleware so new users
          // are never blocked on their first visit.
          if (resource.is_public) {
            await query(
              `INSERT INTO hangout_group_members (group_id, user_id, role)
               VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING`,
              [String(resource.id), String(userId)]
            );
            return { allowed: true, reason: 'auto_joined_public' };
          }
        } catch (memberErr) {
          logger.warn('hasResourceAccess: hangout_group_members check failed', {
            userId, hangoutId: resource.id, error: memberErr.message,
          });
        }
      }
    }
    if (kind === 'creator') {
      if (await EntitlementAccessService.hasEntitlement(userId, 'creator-subscription', { creatorId: String(resource.id) })) {
        return { allowed: true, reason: 'scoped_creator_subscription', scoped: true };
      }
      // Phase 1 2x1 launch bundle: having channel-access for this creator's paid channel
      // also unlocks their profile exclusive content.
      try {
        const creatorChannelRows = await query(
          `SELECT id FROM creator_channels WHERE creator_id = $1 AND access_type IN ('paid', 'subscription') LIMIT 5`,
          [String(resource.id)]
        );
        for (const ch of creatorChannelRows.rows) {
          if (await EntitlementAccessService.hasEntitlement(userId, 'channel-access', { creatorId: String(ch.id) })) {
            return { allowed: true, reason: 'phase1_bundle_via_channel', scoped: true };
          }
        }
      } catch (bundleErr) {
        logger.warn('hasResourceAccess: phase1 bundle check failed (non-fatal)', {
          userId, kind, resourceId, error: bundleErr.message,
        });
      }
    }

    // 4. kind-specific resolution
    if (kind === 'channel') {
      const accessType = resource.access_type || 'free';
      if (accessType === 'free') {
        // Even "free" channels require at least a pnp-member entitlement.
        const hasMember = await EntitlementAccessService.hasEntitlement(userId, 'pnp-member');
        const hasPrime = hasMember ? false : await EntitlementAccessService.hasEntitlement(userId, 'prime');
        if (!hasMember && !hasPrime) {
          return {
            allowed: false,
            reason: 'requires_member',
            accessType: 'free',
            code: 'MEMBER_REQUIRED',
          };
        }
        return { allowed: true, reason: 'member_free_channel' };
      }
      if (accessType === 'prime') {
        // PRIME channel — only the 'prime' entitlement unlocks it.
        if (await EntitlementAccessService.hasEntitlement(userId, 'prime')) {
          return { allowed: true, reason: 'prime_entitlement' };
        }
        return {
          allowed: false,
          reason: 'requires_prime',
          accessType: 'prime',
          code: 'PRIME_REQUIRED',
        };
      }
      if (accessType === 'bts') {
        // BTS channel — gated by an active bts_subscription (Crystal Service).
        // Owner bypass already handled above. Anyone else needs the paid
        // service booking within the past 30 days.
        try {
          const CrystalSvc = require('./crystalServiceService');
          const creatorId = resource.creator_id ? String(resource.creator_id) : null;
          if (creatorId && await CrystalSvc.hasActiveBtsSubscription(userId, creatorId)) {
            return { allowed: true, reason: 'bts_subscription_active', scoped: true };
          }
        } catch (btsErr) {
          logger.warn('hasResourceAccess: BTS check failed', {
            userId, resourceId: resource.id, error: btsErr.message,
          });
        }
        return {
          allowed: false,
          reason: 'requires_bts_subscription',
          accessType: 'bts',
          creatorId: resource.creator_id ? String(resource.creator_id) : undefined,
          code: 'BTS_SUBSCRIPTION_REQUIRED',
        };
      }
      if (accessType === 'paid' || accessType === 'subscription') {
        // Paid/subscription channels = monthly subscription, BASIC or PRIME
        // members only. FREE users must upgrade first.
        const hasMember = await EntitlementAccessService.hasEntitlement(userId, 'pnp-member');
        const hasPrime = hasMember ? false : await EntitlementAccessService.hasEntitlement(userId, 'prime');
        if (!hasMember && !hasPrime) {
          return {
            allowed: false,
            reason: 'requires_member',
            accessType,
            creatorId: resource.creator_id ? String(resource.creator_id) : undefined,
            priceUsd: resource.price_usd ? Number(resource.price_usd) : undefined,
            code: 'MEMBER_REQUIRED',
          };
        }
        // System channels (e.g. PNP Latino TV) are included in the PRIME bundle.
        if (resource.is_system && (hasPrime || await EntitlementAccessService.hasEntitlement(userId, 'prime'))) {
          return { allowed: true, reason: 'prime_bundle_system_channel' };
        }
        // Member/Prime but no scoped entitlement → must subscribe to this channel.
        if (accessType === 'subscription') {
          return {
            allowed: false,
            reason: 'requires_subscription',
            accessType: 'subscription',
            creatorId: String(resource.creator_id),
            code: 'CREATOR_SUBSCRIPTION_REQUIRED',
          };
        }
        return {
          allowed: false,
          reason: 'requires_payment',
          accessType: 'paid',
          creatorId: resource.creator_id ? String(resource.creator_id) : undefined,
          priceUsd: resource.price_usd ? Number(resource.price_usd) : undefined,
          code: 'PAYMENT_REQUIRED',
        };
      }
    }

    if (kind === 'hangout') {
      // Channel-linked hangouts delegate to the channel's access model.
      if (resource.channel_id) {
        return EntitlementAccessService.hasResourceAccess(userId, 'channel', resource.channel_id);
      }
      if (resource.is_paid) {
        // Paid hangout = monthly subscription. BASIC/PRIME only; FREE must upgrade.
        const hasMember = await EntitlementAccessService.hasEntitlement(userId, 'pnp-member');
        const hasPrime = hasMember ? false : await EntitlementAccessService.hasEntitlement(userId, 'prime');
        if (!hasMember && !hasPrime) {
          return {
            allowed: false,
            reason: 'requires_member',
            accessType: 'paid',
            creatorId: resource.creator_id ? String(resource.creator_id) : undefined,
            priceUsd: resource.price_usd ? Number(resource.price_usd) : undefined,
            code: 'MEMBER_REQUIRED',
          };
        }
        return {
          allowed: false,
          reason: 'requires_payment',
          accessType: 'paid',
          creatorId: resource.creator_id ? String(resource.creator_id) : undefined,
          priceUsd: resource.price_usd ? Number(resource.price_usd) : undefined,
          code: 'PAYMENT_REQUIRED',
        };
      }
      // Free community hangout → require pnp-member (handled by fallback below)
    }

    if (kind === 'creator') {
      // Viewing a creator profile itself is public. Callers should only use
      // hasResourceAccess('creator', id) when gating creator-exclusive content.
      return {
        allowed: false,
        reason: 'requires_subscription',
        accessType: 'subscription',
        creatorId: String(resource.id),
        code: 'CREATOR_SUBSCRIPTION_REQUIRED',
      };
    }

    // 6. Free-community fallback: require pnp-member for everything else.
    if (await EntitlementAccessService.hasEntitlement(userId, 'pnp-member')) {
      return { allowed: true, reason: 'pnp_member' };
    }
    return {
      allowed: false,
      reason: 'requires_member',
      code: 'MEMBER_REQUIRED',
    };
  }

  /**
   * Express middleware factory that requires scoped resource access.
   * Reads the resource id from req.params[paramName]. On deny, returns a
   * structured 403 the frontend can use to render the correct payment modal.
   *
   * @param {'channel'|'hangout'|'creator'} kind
   * @param {string} [paramName='id']
   * @returns {import('express').RequestHandler}
   */
  static requireResourceAccess(kind, paramName = 'id') {
    return async (req, res, next) => {
      const user = req.session?.user;
      if (!user?.id) {
        return res.status(401).json({ success: false, error: 'Authentication required', code: 'AUTH_REQUIRED' });
      }
      // Admins bypass (unless they've toggled God Mode off)
      if (EntitlementAccessService.isEffectivelyAdmin(user)) return next();
      if (EntitlementAccessService.isSuperGod(user.id)) return next();

      const resourceId = req.params?.[paramName];
      if (!resourceId) {
        return res.status(400).json({ success: false, error: `Missing ${paramName} param` });
      }

      // Hangout creator shortcut: owner of a hangout (or parent topic) always bypasses.
      // Belt-and-suspenders alongside the selfOwned check inside hasResourceAccess.
      if (kind === 'hangout') {
        try {
          const { rows: ownerRows } = await query(
            `SELECT 1 FROM hangout_groups h
             WHERE h.id = $1::int
               AND (h.creator_id = $2
                    OR EXISTS (
                      SELECT 1 FROM hangout_groups p
                      WHERE p.id = h.parent_group_id AND p.creator_id = $2
                    ))
             LIMIT 1`,
            [resourceId, String(user.id)]
          );
          if (ownerRows.length > 0) return next();
        } catch (ownerErr) {
          logger.warn('requireResourceAccess: hangout creator check failed, falling through', {
            userId: user.id, hangoutId: resourceId, error: ownerErr.message,
          });
        }
      }

      const decision = await EntitlementAccessService.hasResourceAccess(user.id, kind, resourceId);
      if (decision.allowed) return next();

      // Map decision to HTTP response
      const status =
        decision.code === 'AUTH_REQUIRED' ? 401 :
        decision.code === 'NOT_FOUND' ? 404 :
        decision.code === 'ACCOUNT_SUSPENDED' ? 403 :
        403;

      return res.status(status).json({
        success: false,
        error: decision.reason || 'Access denied',
        code: decision.code || 'ACCESS_DENIED',
        accessType: decision.accessType,
        creatorId: decision.creatorId,
        priceUsd: decision.priceUsd,
        scoped: decision.scoped === true,
        kind,
        resourceId,
        upgradeUrl: decision.code === 'PRIME_REQUIRED' || decision.code === 'MEMBER_REQUIRED' ? '/subscribe' : undefined,
      });
    };
  }

  /**
   * Aggregate structured access data for the My Access user page.
   * Returns a flat object: global membership, paid channels, subscribed creators,
   * paid hangouts, and private call credit count.
   *
   * @param {string|number} userId
   * @returns {Promise<{
   *   tier: 'PRIME'|'BASIC'|'FREE',
   *   global: {primeExpiresAt: string|null, primeLifetime: boolean,
   *            memberExpiresAt: string|null, memberLifetime: boolean,
   *            privateCallCredits: number},
   *   channels: Array<{id, name, coverUrl, creatorId, creatorHandle, expiresAt, isLifetime, url}>,
   *   hangouts: Array<{id, name, avatarUrl, expiresAt, isLifetime, url}>,
   *   creators: Array<{id, displayName, handle, avatarUrl, expiresAt, isLifetime, url}>
   * }>}
   */
  static async getUserResourceAccess(userId) {
    const empty = {
      tier: 'FREE',
      global: {
        primeExpiresAt: null, primeLifetime: false,
        memberExpiresAt: null, memberLifetime: false,
        privateCallCredits: 0,
      },
      channels: [],
      hangouts: [],
      creators: [],
    };
    if (!userId) return empty;

    try {
      const [entRes, tier] = await Promise.all([
        query(`
          SELECT ue.id, ue.add_on_id, ue.creator_id, ue.is_lifetime, ue.expires_at,
                 ue.is_consumed, ue.granted_at
            FROM user_entitlements ue
            WHERE ue.user_id = $1
              AND ue.is_consumed = false
              AND (ue.is_lifetime = true OR (ue.expires_at IS NOT NULL AND ue.expires_at > NOW()))
            ORDER BY ue.granted_at DESC
        `, [String(userId)]),
        EntitlementAccessService.getUserLabel(userId),
      ]);

      const rows = entRes.rows;
      const result = { ...empty, tier, channels: [], hangouts: [], creators: [] };

      // Partition rows by add_on_id
      const channelRows = [];
      const hangoutRows = [];
      const creatorRows = [];
      let privateCallCredits = 0;

      for (const r of rows) {
        if (r.add_on_id === 'prime') {
          result.global.primeExpiresAt = r.expires_at;
          result.global.primeLifetime = !!r.is_lifetime;
        } else if (r.add_on_id === 'pnp-member') {
          result.global.memberExpiresAt = r.expires_at;
          result.global.memberLifetime = !!r.is_lifetime;
        } else if (r.add_on_id === 'private-calls') {
          privateCallCredits += 1;
        } else if (r.add_on_id === 'channel-access' && r.creator_id) {
          channelRows.push(r);
        } else if (r.add_on_id === 'hangout-access' && r.creator_id) {
          hangoutRows.push(r);
        } else if (r.add_on_id === 'creator-subscription' && r.creator_id) {
          creatorRows.push(r);
        }
      }
      // Also count unconsumed private-calls credits
      // (we already counted above; include legacy consumed=false rows that are lifetime)
      result.global.privateCallCredits = privateCallCredits;

      // Resolve display metadata in parallel.
      // Note: creator_id in a user_entitlements row is the SCOPE id for that
      // add-on — a channel id, hangout id, or user id depending on the add_on_id.
      const [channelMeta, hangoutMeta, creatorMeta] = await Promise.all([
        channelRows.length > 0
          ? query(
              `SELECT id, name, cover_image_url, creator_id FROM creator_channels WHERE id::text = ANY($1::text[])`,
              [channelRows.map((r) => String(r.creator_id))]
            ).then((x) => x.rows).catch(() => [])
          : Promise.resolve([]),
        hangoutRows.length > 0
          ? query(
              `SELECT id, name, avatar_url FROM hangout_groups WHERE id::text = ANY($1::text[])`,
              [hangoutRows.map((r) => String(r.creator_id))]
            ).then((x) => x.rows).catch(() => [])
          : Promise.resolve([]),
        creatorRows.length > 0
          ? query(
              `SELECT id, first_name, last_name, username, photo_file_id FROM users WHERE id = ANY($1::text[])`,
              [creatorRows.map((r) => String(r.creator_id))]
            ).then((x) => x.rows).catch(() => [])
          : Promise.resolve([]),
      ]);

      const chById = new Map(channelMeta.map((c) => [String(c.id), c]));
      const hgById = new Map(hangoutMeta.map((h) => [String(h.id), h]));
      const crById = new Map(creatorMeta.map((u) => [String(u.id), u]));

      result.channels = channelRows.map((r) => {
        const meta = chById.get(String(r.creator_id)) || {};
        return {
          id: String(r.creator_id),
          name: meta.name || 'Channel',
          coverUrl: meta.cover_image_url || null,
          creatorId: meta.creator_id ? String(meta.creator_id) : null,
          expiresAt: r.expires_at,
          isLifetime: !!r.is_lifetime,
          url: `/channels/${r.creator_id}`,
        };
      });

      result.hangouts = hangoutRows.map((r) => {
        const meta = hgById.get(String(r.creator_id)) || {};
        return {
          id: String(r.creator_id),
          name: meta.name || 'Hangout',
          avatarUrl: meta.avatar_url || null,
          expiresAt: r.expires_at,
          isLifetime: !!r.is_lifetime,
          url: `/chat/${r.creator_id}`,
        };
      });

      result.creators = creatorRows.map((r) => {
        const meta = crById.get(String(r.creator_id)) || {};
        const displayName =
          [meta.first_name, meta.last_name].filter(Boolean).join(' ').trim()
          || meta.username
          || 'Creator';
        return {
          id: String(r.creator_id),
          displayName,
          handle: meta.username || null,
          avatarUrl: meta.photo_file_id || null,
          expiresAt: r.expires_at,
          isLifetime: !!r.is_lifetime,
          url: `/profile/${r.creator_id}`,
        };
      });

      return result;
    } catch (err) {
      logger.error('EntitlementAccessService.getUserResourceAccess failed', {
        userId, error: err.message,
      });
      return empty;
    }
  }
  /**
   * Grant a 3-day PRIME trial to a user.
   * Fire-and-forget safe — never throws. Skips silently if the user already
   * holds any active prime entitlement (paid or lifetime).
   *
   * @param {string|number} userId
   */
  static async grantTrialPrime(userId) {
    if (!userId) return;
    try {
      const { getClient } = require('../config/postgres');
      const client = await getClient();
      try {
        await client.query('BEGIN');
        // Re-grant only if the existing row was the trial plan AND has already expired.
        // Paid or lifetime prime rows (different source_plan_id or expires_at IS NULL) are never overwritten.
        const primeResult = await client.query(`
          INSERT INTO user_entitlements (user_id, add_on_id, expires_at, source_plan_id, auto_renew)
          VALUES ($1, 'prime', NOW() + INTERVAL '24 hours', 'prime-trial-3d', false)
          ON CONFLICT (user_id, add_on_id, creator_id) DO UPDATE
            SET expires_at = NOW() + INTERVAL '24 hours', source_plan_id = 'prime-trial-3d'
            WHERE user_entitlements.source_plan_id = 'prime-trial-3d'
              AND user_entitlements.expires_at < NOW()
          RETURNING xmax
        `, [String(userId)]);
        const memberResult = await client.query(`
          INSERT INTO user_entitlements (user_id, add_on_id, expires_at, source_plan_id, auto_renew)
          VALUES ($1, 'pnp-member', NOW() + INTERVAL '24 hours', 'prime-trial-3d', false)
          ON CONFLICT (user_id, add_on_id, creator_id) DO UPDATE
            SET expires_at = NOW() + INTERVAL '24 hours', source_plan_id = 'prime-trial-3d'
            WHERE user_entitlements.source_plan_id = 'prime-trial-3d'
              AND user_entitlements.expires_at < NOW()
          RETURNING xmax
        `, [String(userId)]);
        await client.query('COMMIT');

        const primeGranted = primeResult.rows.length > 0;
        if (!primeGranted) {
          logger.info('Trial PRIME skipped — user already holds active entitlement', { userId });
        } else {
          logger.info('Trial PRIME granted', { userId, plan: 'prime-trial-3d' });
        }
        // Log member row independently (they should always match, but flag divergence)
        if (primeGranted && memberResult.rows.length === 0) {
          logger.warn('Trial PRIME granted but pnp-member row skipped (active non-trial row present)', { userId });
        }
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      await EntitlementAccessService.recomputeUserTier(userId);
      await EntitlementAccessService.invalidateCache(userId);
    } catch (err) {
      logger.error('EntitlementAccessService.grantTrialPrime failed', { userId, error: err.message });
    }
  }
}

module.exports = EntitlementAccessService;
module.exports.isPrimeCoFounder = isPrimeCoFounder;
module.exports.PRIME_COFOUNDER_IDS = PRIME_COFOUNDER_IDS;
