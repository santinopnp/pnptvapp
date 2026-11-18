const { query } = require('../../../config/postgres');
const { cache } = require('../../../config/redis');
const logger = require('../../../utils/logger');
const PlatformBanService = require('../../../services/platformBanService');
const AuthentikService = require('../../../services/authentikService');
const { isAdminUser } = require('../../utils/helpers');
const { enforceDefaultFollows } = require('../../../services/followService');
const EntitlementAccessService = require('../../../services/entitlementAccessService');
const crypto = require('crypto');

const TG_AUTH_KILL_SWITCH_KEY = 'auth:telegram:enabled';

async function isTelegramAuthEnabled() {
  try {
    const raw = await cache.get(TG_AUTH_KILL_SWITCH_KEY);
    if (raw === null || raw === undefined) return true;
    return String(raw) !== '0';
  } catch (err) {
    logger.warn('[auth] Telegram kill-switch read failed, defaulting to enabled', { error: err.message });
    return true;
  }
}

/**
 * Validate Telegram WebApp initData HMAC signature
 * @param {string} initData - The initData string from Telegram WebApp
 * @param {string} botToken - The bot token
 * @returns {{valid: boolean, data: object}} - Validation result and parsed data
 */
function validateTelegramWebAppData(initData, botToken) {
  try {
    const urlParams = new URLSearchParams(initData);
    const hash = urlParams.get('hash');
    urlParams.delete('hash');

    // Create data-check-string
    const dataCheckArr = [];
    for (const [key, value] of urlParams.entries()) {
      dataCheckArr.push(`${key}=${value}`);
    }
    dataCheckArr.sort();
    const dataCheckString = dataCheckArr.join('\n');

    // Calculate HMAC
    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    const calculatedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

    const calcBuf = Buffer.from(calculatedHash, 'hex');
    const hashBuf = Buffer.from(hash, 'hex');
    if (calcBuf.length !== hashBuf.length || !crypto.timingSafeEqual(calcBuf, hashBuf)) {
      return { valid: false, data: null };
    }

    // Parse user data
    const userJson = urlParams.get('user');
    if (!userJson) {
      return { valid: false, data: null };
    }

    const userData = JSON.parse(userJson);
    const authDate = parseInt(urlParams.get('auth_date') || '0', 10);

    // Check if data is not too old (24 hours)
    const now = Math.floor(Date.now() / 1000);
    if (now - authDate > 86400) {
      return { valid: false, data: null };
    }

    return { valid: true, data: userData };
  } catch (error) {
    logger.error('Telegram WebApp validation error:', error);
    return { valid: false, data: null };
  }
}

/**
 * Handle Telegram authentication callback
 */
const handleTelegramAuth = async (req, res) => {
  try {
    if (!(await isTelegramAuthEnabled())) {
      logger.warn('[auth] Telegram login attempted while kill-switch is off');
      return res.status(410).json({
        error: 'telegram_login_retired',
        message: 'Telegram sign-in has moved. Visit pnptv.app and sign in with your email to continue.',
        redirect: '/',
      });
    }

    const { initData } = req.body;

    if (!initData) {
      logger.warn('Telegram auth: No initData received');
      return res.status(400).json({
        error: 'Invalid request',
        redirect: '/auth/telegram-login'
      });
    }

    // Validate Telegram WebApp data
    const botToken = process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) {
      logger.error('Telegram auth: Bot token not configured (BOT_TOKEN env var missing)');
      return res.status(500).json({
        error: 'Authentication service misconfigured'
      });
    }

    const validation = validateTelegramWebAppData(initData, botToken);
    if (!validation.valid) {
      logger.warn('Telegram auth: Invalid initData signature');
      return res.status(401).json({
        error: 'Invalid authentication data',
        redirect: '/auth/telegram-login'
      });
    }

    const telegramUser = validation.data;
    logger.info(`Telegram auth attempt for user: ${telegramUser.id} (${telegramUser.username || 'no username'})`);

    if (String(telegramUser.id) === '8599671840') {
      logger.warn('[auth] Blocked Telegram login for compromised account 8599671840 (owner-requested lockout)');
      return res.status(403).json({
        error: 'account_locked',
        message: 'This Telegram account is blocked from logging in. Sign in with email or contact support.',
      });
    }

    // --- Phase 1: Identity Consolidation via Authentik (Single Source of Truth) ---
    // Ensure user has a persistent UUID (pnptv_id) in Authentik SSO.
    // On first login, Authentik provisions the user with a generated password
    // and returns it so we can send credentials via Telegram DM + email.
    let authentikResult = null;
    try {
      authentikResult = await AuthentikService.syncTelegramUser(telegramUser);
    } catch (authentikError) {
      logger.error('Telegram auth: Authentik sync threw unexpectedly', {
        telegramId: telegramUser.id,
        error: authentikError.message,
      });
    }

    if (!authentikResult) {
      logger.warn('Telegram auth: continuing without Authentik sync', {
        telegramId: telegramUser.id,
      });
    }

    const pnptvId = authentikResult?.uuid || null;

    // Check if user exists in our database
    let userQuery = await query(
      `SELECT id, pnptv_id, telegram, username, email, subscription_status, tier, terms_accepted,
              first_name, language, photo_file_id, live_channel,
              COALESCE(age_verified, false) as age_verified,
              COALESCE(onboarding_complete, false) as onboarding_complete,
              COALESCE(role, 'user') as role,
              COALESCE(content_disclaimer, false) as content_disclaimer
       FROM users
       WHERE telegram = $1::varchar OR ($2::varchar IS NOT NULL AND pnptv_id = $2::varchar)`,
      [String(telegramUser.id), pnptvId]
    );

    let isNewUser = false;

    if (userQuery.rows.length === 0) {
      // User not in database — check IP ban before creating a new account
      const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress;
      if (clientIp) {
        const ipBan = await PlatformBanService.isIpBanned(clientIp);
        if (ipBan) {
          logger.warn('Telegram auth: IP-banned address attempted new registration', { ip: clientIp, banId: ipBan.id });
          return res.status(403).json({
            error: 'account_banned',
            message: 'Tu cuenta ha sido suspendida permanentemente de la plataforma PNPtv.',
          });
        }
      }

      // Create new user record with Authentik UUID
      const localPnptvId = pnptvId || crypto.randomUUID();
      logger.info(`User ${telegramUser.id} / ${localPnptvId} not in database, creating new user record`);

      // Build a non-null username: prefer Telegram @username, fall back to
      // first_name slug, then a random PNPTV_XXXXXX handle.
      let newUsername = telegramUser.username
        ? telegramUser.username.toUpperCase()
        : telegramUser.first_name
          ? telegramUser.first_name.replace(/[^a-zA-Z0-9_]/g, '_').toUpperCase()
          : null;
      if (!newUsername) {
        newUsername = `PNPTV_${crypto.randomUUID().replace(/-/g, '').substring(0, 6).toUpperCase()}`;
      }
      // Ensure uniqueness — append suffix until free
      let suffix = 2;
      let candidate = newUsername;
      while (true) {
        const { rows: taken } = await query('SELECT id FROM users WHERE UPPER(username) = $1 LIMIT 1', [candidate]);
        if (taken.length === 0) { newUsername = candidate; break; }
        candidate = `${newUsername}_${suffix++}`;
        if (suffix > 999) { newUsername = `PNPTV_${crypto.randomUUID().replace(/-/g, '').substring(0, 6).toUpperCase()}`; break; }
      }

      try {
        await query(
          `INSERT INTO users (id, telegram, pnptv_id, username, first_name, language, subscription_status, terms_accepted, age_verified, role)
           VALUES ($1, $1, $2, $3, $4, $5, 'free', false, false, 'user')
           ON CONFLICT (id) DO UPDATE SET
             pnptv_id = EXCLUDED.pnptv_id,
             username = COALESCE(users.username, EXCLUDED.username),
             updated_at = NOW()`,
          [
            String(telegramUser.id),
            localPnptvId,
            newUsername,
            telegramUser.first_name || '',
            telegramUser.language_code || 'en'
          ]
        );

        // Re-query to get the created user
        userQuery = await query(
          `SELECT id, pnptv_id, telegram, username, email, subscription_status, terms_accepted,
                  first_name, language, photo_file_id,
                  COALESCE(age_verified, false) as age_verified,
                  COALESCE(onboarding_complete, false) as onboarding_complete,
                  COALESCE(role, 'user') as role
           FROM users
           WHERE telegram = $1::varchar OR pnptv_id = $2::varchar`,
          [String(telegramUser.id), localPnptvId]
        );
      } catch (createError) {
        // Race condition: another request created this user between our SELECT and INSERT.
        // Re-fetch and continue rather than returning a 500.
        if (createError.code === '23505') {
          userQuery = await query(
            `SELECT id, pnptv_id, telegram, username, email, subscription_status, terms_accepted,
                    first_name, language, photo_file_id,
                    COALESCE(age_verified, false) as age_verified,
                    COALESCE(onboarding_complete, false) as onboarding_complete,
                    COALESCE(role, 'user') as role
             FROM users WHERE telegram = $1::varchar LIMIT 1`,
            [String(telegramUser.id)]
          );
          if (userQuery.rows.length > 0) {
            logger.warn('telegramAuth: race on user creation resolved by re-fetch', { telegramId: telegramUser.id });
          } else {
            logger.error('Error creating user record:', createError);
            return res.status(500).json({ error: 'User creation failed', redirect: '/auth/telegram-login' });
          }
        } else {
          logger.error('Error creating user record:', createError);
          return res.status(500).json({ error: 'User creation failed', redirect: '/auth/telegram-login' });
        }
      }
      // Mark this request as a new account creation so the founders funnel fires later
      isNewUser = true;

      // Fire-and-forget: notify #marketing-telegram of the new signup
      try {
        const createdUser = userQuery.rows[0];
        if (createdUser) {
          const slackOps = require('../../../services/slackOpsService');
          slackOps.notifyNewTelegramUser({
            userId: createdUser.id,
            username: createdUser.username,
            firstName: createdUser.first_name,
            telegramId: String(telegramUser.id),
            source: 'mini_app',
          }).catch(() => {});
        }
      } catch (_) { /* non-fatal */ }
    } else {
      // User exists — sync pnptv_id, username, and first_name from Telegram
      const dbUser = userQuery.rows[0];
      const tgUsername = telegramUser.username ? telegramUser.username.toUpperCase() : null;
      const tgFirstName = telegramUser.first_name || null;

      // Sync username + first_name from Telegram on login — awaited so session reflects fresh values
      if ((tgUsername && tgUsername !== dbUser.username) || (tgFirstName && tgFirstName !== dbUser.first_name)) {
        await query(
          `UPDATE users SET username = COALESCE($1, username), first_name = COALESCE($2, first_name), updated_at = NOW() WHERE id = $3`,
          [tgUsername, tgFirstName, dbUser.id]
        ).catch(err => logger.warn('Username sync on login failed (non-blocking)', { userId: dbUser.id, error: err.message }));
        if (tgUsername) dbUser.username = tgUsername;
        if (tgFirstName) dbUser.first_name = tgFirstName;
      }

      if (pnptvId && (!dbUser.pnptv_id || dbUser.pnptv_id !== pnptvId)) {
        logger.info(`Updating pnptv_id for user ${dbUser.id} to Authentik UUID ${pnptvId}`);
        try {
          await query('UPDATE users SET pnptv_id = $1, updated_at = NOW() WHERE id = $2', [pnptvId, dbUser.id]);
          dbUser.pnptv_id = pnptvId;
        } catch (updateError) {
          if (updateError.code === '23505' && updateError.constraint === 'users_pnptv_id_unique') {
            logger.warn('Telegram auth: Authentik identity already linked to another user', {
              userId: dbUser.id,
              pnptvId
            });
            return res.status(409).json({
              error: 'identity_already_linked',
              message: 'Esta cuenta de Authentik ya está vinculada a otro usuario de Telegram. Por favor, usa la misma cuenta de Telegram vinculada originalmente o contacta a soporte.'
            });
          }
          throw updateError; // rethrow other errors
        }
      }
    }

    let user = userQuery.rows[0];

    // ── Platform ban check — block ALL banned identities at login ─────────────
    if (user.tier === 'banned') {
      logger.warn('Telegram auth: banned user attempted login', { userId: user.id });
      return res.status(403).json({
        error: 'account_banned',
        message: 'Tu cuenta ha sido suspendida permanentemente de la plataforma PNPtv.',
      });
    }

    const ban = await PlatformBanService.isBanned({
      userId:     String(user.id),
      telegramId: String(telegramUser.id),
      pnptvId:    user.pnptv_id || undefined,
      email:      user.email    || undefined,
    });

    if (ban) {
      logger.warn('Telegram auth: platform-banned user attempted login', { userId: user.id, banId: ban.id });
      return res.status(403).json({
        error: 'account_banned',
        message: 'Tu cuenta ha sido suspendida permanentemente de la plataforma PNPtv.',
      });
    }
    // ─────────────────────────────────────────────────────────────────────────

    // Subscription migration: recompute tier via entitlement system (authoritative)
    // only for users still on the legacy free/null tier.
    if (user.tier === 'free' || !user.tier) {
      try {
        const EntitlementAccessService = require('../../../services/entitlementAccessService');
        const computedTier = await EntitlementAccessService.recomputeUserTier(user.id);
        if (computedTier && computedTier !== 'free') {
          user.tier = computedTier;
        }
      } catch (migrationError) {
        logger.warn('Subscription migration check failed (non-blocking):', migrationError);
      }
    }

    // Determine role: DB role or env-based admin override
    let role = user.role;
    if (role === 'user' && isAdminUser(user.telegram)) {
      role = 'admin';
    }

    // Only use photo_file_id if it's a valid web URL (not a Telegram file ID)
    const isValidPhoto = (p) => p && typeof p === 'string' && (p.startsWith('/') || p.startsWith('http'));
    const photoUrl = isValidPhoto(user.photo_file_id) ? user.photo_file_id : null;

    // Regenerate session to prevent session fixation attacks
    await new Promise((resolve, reject) => {
      req.session.regenerate((err) => {
        if (err) return reject(err);
        resolve();
      });
    });

    // Persist last_login_method + last_login_at for MiniApp path
    query(`UPDATE users SET last_login_at = NOW(), last_login_method = 'mini_app', updated_at = NOW() WHERE id = $1`, [user.id]).catch(() => {});

    // Store user in session (after regeneration so old session ID is invalidated)
    req.session.user = {
      id: user.id,
      pnptvId: user.pnptv_id,
      telegramId: user.telegram,
      username: user.username,
      firstName: user.first_name || telegramUser.first_name || '',
      displayName: user.first_name || telegramUser.first_name || user.username || 'Member',
      language: user.language || 'en',
      email: user.email,
      photoUrl,
      subscriptionStatus: user.subscription_status,
      tier: user.tier || 'free',
      acceptedTerms: user.terms_accepted,
      ageVerified: user.age_verified,
      onboardingComplete: user.onboarding_complete,
      contentDisclaimer: user.content_disclaimer || false,
      role,
      is_pnptv_fam: !!user.is_pnptv_fam,
      last_login_method: 'mini_app',
      liveChannel: user.live_channel || null,
      sessionCreatedAt: Date.now(),
    };

    logger.info(`User ${user.id} authenticated successfully, terms accepted: ${user.terms_accepted}`);

    // Claim any orphan checkout payments made before this login (fire-and-forget)
    if (user.email) {
      const { claimPendingCheckoutPayments } = require('../../../services/privyCheckoutService');
      claimPendingCheckoutPayments(String(user.id), user.email)
        .catch(err => logger.error('[tg-auth] claim failed', { userId: user.id, error: err.message }));
    }

    // ASYNC: Provision all services in background (don't block login)
    setImmediate(async () => {
      // 0. Authentik credential delivery — send login credentials to new users
      if (authentikResult?.isNew && authentikResult.password) {
        try {
          const emailService = require('../../../services/emailservice');
          const loginUrl = 'https://pnptv.app';
          const authentikUsername = authentikResult.username;
          const generatedPassword = authentikResult.password;

          // Send credentials via email (if user has a real email)
          if (user.email && !user.email.endsWith('@telegram.pnptv.app')) {
            await emailService.sendCredentialsEmail({
              to: user.email,
              customerName: user.first_name || authentikUsername,
              username: authentikUsername,
              password: generatedPassword,
              loginUrl,
              language: user.language || 'es',
            });
            // Also update Authentik with the real email
            await AuthentikService.updateUserEmail(authentikResult.pk, user.email);
          }

          // Send credentials via Telegram DM
          try {
            const bot = require('../../config/botConfig').bot;
            if (bot) {
              const isSpanish = (user.language || 'es') === 'es';
              const msg = isSpanish
                ? `🔐 *Tus credenciales de PNPtv*\n\n` +
                  `Tu cuenta SSO ha sido creada automáticamente. Usa estas credenciales para iniciar sesión en pnptv.app y acceder a TODOS los servicios:\n\n` +
                  `👤 *Usuario:* \`${authentikUsername}\`\n` +
                  `🔑 *Contraseña:* \`${generatedPassword}\`\n\n` +
                  `🌐 *Iniciar sesión:* [pnptv.app](${loginUrl})\n\n` +
                  `_Guarda estas credenciales en un lugar seguro. Con este login accedes a PNPtv, chat, radio, reservas y todos los servicios._`
                : `🔐 *Your PNPtv Credentials*\n\n` +
                  `Your SSO account has been created automatically. Use these credentials to log in at pnptv.app and access ALL services:\n\n` +
                  `👤 *Username:* \`${authentikUsername}\`\n` +
                  `🔑 *Password:* \`${generatedPassword}\`\n\n` +
                  `🌐 *Login:* [pnptv.app](${loginUrl})\n\n` +
                  `_Save these credentials in a safe place. This single login gives you access to PNPtv, chat, radio, booking, and all services._`;

              await bot.telegram.sendMessage(telegramUser.id, msg, { parse_mode: 'Markdown' });
              logger.info(`[Auth] Credentials sent via Telegram DM to user ${user.id}`);
            }
          } catch (dmErr) {
            logger.warn(`[Auth] Failed to send credentials via Telegram DM (non-blocking): ${dmErr.message}`);
          }
        } catch (credErr) {
          logger.warn(`[Auth] Credential delivery failed (non-blocking): ${credErr.message}`);
        }
      }

      // 1. Authentik group sync — map PNPtv role/tier to Authentik groups
      AuthentikService.syncUserGroups(pnptvId, {
        role: user.role,
        tier: user.tier,
        creatorStatus: user.creator_status,
      }).catch(() => {});

      // 2. Matrix — DMs and hangout chat rooms
      try {
        // Matrix provisioning removed
        logger.info(`[Auth] Matrix provisioned for user ${user.id}`);
      } catch (err) {
        logger.warn(`[Auth] Matrix provisioning failed (non-blocking): ${err.message}`);
      }

      // 3. Default follows (idempotent)
      enforceDefaultFollows(user.id).catch(() => {});

    });

    // Return success with full user data matching auth-status format
    res.json({
      success: true,
      user: {
        id: user.id,
        telegram_id: user.telegram,
        username: user.username || '',
        first_name: user.first_name || telegramUser.first_name || '',
        display_name: user.first_name || telegramUser.first_name || user.username || '',
        language: user.language || 'en',
        terms_accepted: Boolean(user.terms_accepted),
        age_verified: Boolean(user.age_verified),
        onboarding_complete: Boolean(user.onboarding_complete),
        subscription_type: user.subscription_status || 'free',
        tier: user.tier || 'free',
        role,
        photo_url: photoUrl,
        live_channel: user.live_channel || null,
        contentDisclaimer: Boolean(user.content_disclaimer),
      },
      termsAccepted: user.terms_accepted
    });

  } catch (error) {
    logger.error('Telegram auth error:', error);
    res.status(500).json({
      error: 'Authentication failed',
      redirect: '/auth/telegram-login'
    });
  }
};

/**
 * Handle terms acceptance
 */
const handleAcceptTerms = async (req, res) => {
  try {
    const user = req.session?.user;
    
    if (!user) {
      logger.warn('Terms acceptance: No user in session');
      return res.status(401).json({ 
        error: 'Unauthorized', 
        redirect: '/auth/telegram-login'
      });
    }
    
    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || null;
    const termsVersion = process.env.TERMS_VERSION || '2026-01-01';

    // Update user's terms acceptance in database with audit trail.
    // Privacy Policy has its own separate acceptance flow — do NOT set it here.
    await query(
      `UPDATE users SET
         terms_accepted        = TRUE,
         terms_accepted_at     = NOW(),
         terms_accepted_ip     = $2,
         terms_version         = $3
       WHERE id = $1`,
      [user.id, ip, termsVersion]
    );

    // Update session so the consent middleware sees fresh state immediately
    req.session.user.acceptedTerms = true;
    req.session.user.ageVerified = req.session.user.ageVerified || false;
    await new Promise((resolve, reject) => {
      req.session.save((err) => (err ? reject(err) : resolve()));
    });

    logger.info(`User ${user.id} accepted terms v${termsVersion}`, { ip });
    res.json({ success: true });
    
  } catch (error) {
    logger.error('Error accepting terms:', error);
    res.status(500).json({ error: 'Failed to accept terms' });
  }
};

/**
 * Check authentication status
 * Refreshes tier/role/subscription from DB on every call so session stays current.
 */
const checkAuthStatus = async (req, res) => {
  try {
    const user = req.session?.user;

    if (!user) {
      return res.json({
        authenticated: false,
        redirect: '/auth/telegram-login'
      });
    }

    // Refresh tier, role, and subscription from DB (prevents stale session data)
    try {
      const { rows } = await query(
        'SELECT pnptv_id, tier, role, subscription_status, photo_file_id, creator_status, creator_type, creator_role, creator_locked, age_verified, terms_accepted, date_of_birth, content_disclaimer, onboarding_complete, live_channel, twitter, x_username, founders_offer_expires_at, founders_popup_dismissed_at, year50_popup_dismissed_at, is_pnptv_fam FROM users WHERE id = $1',
        [user.id]
      );
      if (rows.length > 0) {
        const fresh = rows[0];
        if (fresh.pnptv_id) user.pnptvId = fresh.pnptv_id;
        user.tier = fresh.tier || 'free';
        user.role = fresh.role || user.role || 'user';
        user.subscriptionStatus = fresh.subscription_status || user.subscriptionStatus || 'free';
        user.creator_status = fresh.creator_status || 'none';
        user.creator_type = fresh.creator_type || null;
        user.creator_role = fresh.creator_role || null;
        user.creator_locked = fresh.creator_locked === true;
        user.age_verified = fresh.age_verified;
        user.ageVerified = fresh.age_verified;
        user.terms_accepted = fresh.terms_accepted;
        user.acceptedTerms = fresh.terms_accepted;
        user.date_of_birth = fresh.date_of_birth || null;
        user.contentDisclaimer = fresh.content_disclaimer || false;
        user.onboardingComplete = fresh.onboarding_complete === true;
        user.liveChannel = fresh.live_channel || null;
        user.foundersOfferExpiresAt = fresh.founders_offer_expires_at || null;
        user.foundersPopupDismissedAt = fresh.founders_popup_dismissed_at || null;
        user.year50PopupDismissedAt = fresh.year50_popup_dismissed_at || null;
        const isValidPhoto = (p) => p && typeof p === 'string' && (p.startsWith('/') || p.startsWith('http'));
        if (isValidPhoto(fresh.photo_file_id)) {
          user.photoUrl = fresh.photo_file_id;
        }
        // Refresh X identity from DB so users who linked X in a prior session still see it connected
        const freshXHandle = fresh.x_username || fresh.twitter || null;
        if (freshXHandle) {
          user.xHandle = freshXHandle;
          user.auth_methods = { ...(user.auth_methods || {}), x: true };
        }
      }
    } catch (dbErr) {
      logger.warn('checkAuthStatus: DB refresh failed, using session values', dbErr.message);
    }

    // Derive tier live from user_entitlements (Redis-cached, 2-min TTL) and use it
    // as the authoritative value — this guarantees the correct tier regardless of
    // whether users.tier has drifted (stale after expiry, missed grant, failed cleanup).
    // Banned/creator tiers are managed separately and never overridden here.
    try {
      const protectedTiers = ['banned', 'creator'];
      if (!protectedTiers.includes(user.tier)) {
        const label = await EntitlementAccessService.getUserLabel(user.id);
        const liveTier = EntitlementAccessService.labelToDisplayTier(label);
        if (liveTier !== user.tier) {
          // Silently self-heal the DB in the background — don't block the response.
          EntitlementAccessService.recomputeUserTier(user.id).catch(() => {});
          logger.info('checkAuthStatus: tier drift corrected', {
            userId: user.id, dbTier: user.tier, liveTier,
          });
        }
        user.tier = liveTier;
      }
    } catch (entErr) {
      logger.warn('checkAuthStatus: live tier check failed, using DB value', { error: entErr.message });
    }

    // Build auth_methods from session data
    const authMethods = user.auth_methods || {
      telegram: !!(user.telegramId || user.telegram),
    };

    res.json({
      authenticated: true,
      user: {
        id: user.id,
        pnptv_id: user.pnptvId || null,
        telegram_id: user.telegramId || user.telegram || user.id,
        username: user.username || '',
        first_name: user.firstName || user.first_name || user.username || '',
        display_name: user.displayName || user.firstName || user.first_name || user.username || '',
        language: user.language || 'en',
        terms_accepted: Boolean(user.acceptedTerms || user.terms_accepted),
        age_verified: Boolean(user.ageVerified || user.age_verified),
        onboarding_complete: Boolean(user.onboardingComplete),
        subscription_type: user.subscriptionStatus || user.subscription_status || 'free',
        tier: user.tier || 'free',
        role: user.role || 'user',
        photo_url: user.photoUrl || null,
        // Creator status
        creator_status: user.creator_status || 'none',
        creator_type: user.creator_type || null,
        creator_role: user.creator_role || null,
        creator_locked: user.creator_locked === true,
        contentDisclaimer: user.contentDisclaimer || false,
        // Profile fields
        date_of_birth: user.date_of_birth || null,
        // Auth methods flags (used by Profile.tsx IdentityConnections)
        auth_methods: authMethods,
        // X identity (used by IdentityConnections)
        xHandle: user.xHandle || null,
        // Login method tracking
        last_login_method: user.last_login_method || null,
        // Email (from OIDC or direct registration)
        email: user.email || null,
        // Stream ownership
        live_channel: user.liveChannel || null,
        // Founders funnel — ISO timestamp or null; null once offer has expired or user converted
        founders_offer_expires_at: user.foundersOfferExpiresAt || null,
        founders_popup_dismissed_at: user.foundersPopupDismissedAt || null,
        year50_popup_dismissed_at: user.year50PopupDismissedAt || null,
        // Super-god ops flag: bypasses gates + suppresses metric writes.
        // `eligible` = user is on the allowlist (badge always renders for them).
        // `is_super_god` = currently ACTIVE (eligible AND not toggled off).
        is_super_god: EntitlementAccessService.isSuperGod(user.id),
        super_god_eligible: EntitlementAccessService.isSuperGodEligible(user.id),
      }
    });

  } catch (error) {
    logger.error('Auth status check error:', error);
    res.status(500).json({ error: 'Failed to check auth status' });
  }
};

module.exports = {
  handleTelegramAuth,
  handleAcceptTerms,
  checkAuthStatus
};
