'use strict';

const { query, getClient } = require('../../../config/postgres');
const { checkOutgoingText } = require('../../../services/antiLeakageGuard');
const logger = require('../../../utils/logger');
const { getRedis } = require('../../../config/redis');
const socketSingleton = require('../../../services/socketSingleton');
const userService = require('../../../services/userService');
const NotificationEmitter = require('../../../services/notificationEmitter');
const { hasAccess } = require('../../../services/accessService');
// Matrix removed — no-op stub; fire-and-forget calls silently resolve
const _noop = () => Promise.resolve();
const matrixService = new Proxy({}, { get: () => _noop });
const BlockedUser = require('../../../models/blockedUser');
const sharp = require('sharp');
const path = require('path');
const fs = require('fs').promises;
// getBotInstance is lazy-required inside getVideoChatStatus to avoid circular dependency
const { invalidateLinkedCache } = require('../../core/middleware/groupSecurityEnforcement');
const wellnessModeService = require('../../../services/wellnessModeService');
const mentionService = require('../../../services/mentionService');
const {
  SANTINO_PRIME_HANGOUT_GROUP_ID,
} = require('../../../config/monetizationConfig');

// A hangout is a PRIME co-founder room if it IS a root PRIME hangout or a topic under one.
function isPrimeCoFounderHangout(groupId, parentGroupId) {
  const gid = Number(groupId);
  const pid = parentGroupId != null ? Number(parentGroupId) : null;
  return gid === SANTINO_PRIME_HANGOUT_GROUP_ID
      || pid === SANTINO_PRIME_HANGOUT_GROUP_ID;
}

// In-memory cache for Telegram video chat status (30s TTL)
const _videoChatCache = new Map();
const VIDEO_CHAT_CACHE_TTL = 30 * 1000;

// Check if a photo path is a valid web URL (not a Telegram file ID)
const isValidPhotoUrl = (p) => p && typeof p === 'string' && (p.startsWith('/') || p.startsWith('http'));

const authGuard = (req, res) => {
  const user = req.session?.user;
  if (!user) { res.status(401).json({ error: 'Not authenticated' }); return null; }
  return user;
};

// Check if user is a non-banned member of the group
const isMember = async (groupId, userId) => {
  const { rows } = await query(
    `SELECT 1 FROM hangout_group_members hgm
     WHERE hgm.group_id = COALESCE(
       (SELECT parent_group_id FROM hangout_groups WHERE id = $1 AND parent_group_id IS NOT NULL),
       $1
     )
     AND hgm.user_id = $2 AND (hgm.is_banned = false OR hgm.is_banned IS NULL)`,
    [groupId, userId]
  );
  return rows.length > 0;
};

// Auto-join the main community group for everyone (Redis-cached per user, 1h TTL)
const ensureMainGroupMembership = async (userId) => {
  const redis = getRedis();
  const cacheKey = `hangout:main_member:${userId}`;
  if (await redis.get(cacheKey)) return;
  await query(
    `INSERT INTO hangout_group_members (group_id, user_id, role)
     SELECT id, $1, 'member' FROM hangout_groups WHERE is_main = true
     ON CONFLICT DO NOTHING`,
    [userId]
  );
  await redis.set(cacheKey, '1', 'EX', 3600);
};

// Auto-join the language-specific group (EN or ES) matching the user's preferred language.
// Admins must configure groups by setting hangout_groups.language_code = 'en' or 'es'
// on the desired group via SQL or the admin UI. No group is created automatically.
// If no group with the matching language_code exists, this is a silent no-op.
const ensureLanguageGroupMembership = async (userId, languageCode) => {
  if (!languageCode) return;
  const lc = String(languageCode).toLowerCase().slice(0, 2);
  if (!['en', 'es'].includes(lc)) return;
  const { rows } = await query(
    `SELECT id FROM hangout_groups WHERE language_code = $1 ORDER BY id ASC LIMIT 1`,
    [lc]
  );
  if (rows.length === 0) return;
  await query(
    `INSERT INTO hangout_group_members (group_id, user_id, role)
     VALUES ($1, $2, 'member') ON CONFLICT (group_id, user_id) DO NOTHING`,
    [rows[0].id, userId]
  );
};

// Normalize a message row: strip invalid photo_urls, include all media fields
const normalizeMessage = (m) => ({
  ...m,
  photo_url: isValidPhotoUrl(m.photo_url) ? m.photo_url : null,
});

const buildReplyPreviewText = (row) => {
  if (!row || row.is_deleted) return '[deleted]';
  if (row.message_type === 'post_card') {
    const snap = row.meta?.snapshot || null;
    const note = typeof snap?.note === 'string' ? snap.note.trim() : '';
    const preview = typeof snap?.content === 'string' ? snap.content.trim() : '';
    if (note) return note.slice(0, 100);
    if (preview) return preview.slice(0, 100);
    if (snap?.mediaType === 'image') return '[shared photo]';
    if (snap?.mediaType === 'video') return '[shared video]';
    if (snap?.mediaType === 'audio') return '[shared audio]';
    return '[shared post]';
  }
  if (typeof row.content === 'string' && row.content.trim()) return row.content.trim().slice(0, 100);
  if (row.media_type === 'image') return '[photo]';
  if (row.media_type === 'video') return '[video]';
  if (row.media_type === 'audio') return '[voice]';
  return '[media]';
};

// Migration: add first_topic_visit_done column if it doesn't exist yet
(async () => {
  try {
    const { query: pgQuery } = require('../../../config/postgres');
    await pgQuery(`ALTER TABLE hangout_group_members ADD COLUMN IF NOT EXISTS first_topic_visit_done BOOLEAN NOT NULL DEFAULT false`);
  } catch (_) {}
})();

// sendHangoutWelcome — posts a system welcome message to the New Members topic.
// topicId must be the id of the "New Members" child hangout_group row, not the parent group.
// Called only on group CREATION (not on every join).
async function sendHangoutWelcome(topicId, _groupName, groupRules, _userId, _firstName) {
  if (!topicId) return;
  try {
    const welcomeText = [
      '👋 Bienvenido/a a este hangout!',
      '',
      '📋 **Reglas del grupo:**',
      groupRules || 'Respeta a los demás miembros. Contenido adulto permitido según las normas de la comunidad.',
      '',
      '📌 **Instrucciones:**',
      '• Preséntate aquí en #new-members',
      '• Explora los demás temas: #general, #pnp-media, #wall-of-fame',
      '• El #wall-of-fame muestra el contenido más destacado — ¡comparte lo mejor!',
      '',
      '🔞 Este espacio es para adultos (+18). Disfruta con respeto. 🏳️‍🌈',
    ].join('\n');

    await query(
      `INSERT INTO chat_messages (room, user_id, username, first_name, photo_url, content, reply_to_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        `hangout:${topicId}`,
        '8552451957',
        'pnptv',
        'PNPtv! News',
        null,
        welcomeText,
        null,
      ]
    );
  } catch (err) {
    logger.warn('sendHangoutWelcome error (non-fatal)', { topicId, error: err.message });
  }
}

// GET /api/webapp/hangouts/groups
// Unread counts are tracked via Redis (set by matrixMessageController + hangoutMediaController).
// Messages live in Matrix — no chat_messages dependency.
const listGroups = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  try {
    // Auto-join main group
    await ensureMainGroupMembership(user.id);
    await ensureLanguageGroupMembership(user.id, user.language);

    // Single LATERAL JOIN replaces two correlated subqueries that were
    // running per group row (262k seq_scans observed pre-optimization).
    // active_call resolves with one index scan per row instead of two.
    const { rows } = await query(
      `SELECT g.id, g.name, g.description, g.avatar_url, g.creator_id,
              g.is_main, g.is_wall_of_fame, g.is_public, g.access_level, g.max_members, g.created_at, g.feed_visibility,
              g.is_read_only, g.slow_mode_seconds, g.tags, g.rules,
              g.telegram_chat_id, g.telegram_invite_link, g.is_paid, g.price_usd, g.channel_id,
              (SELECT COUNT(*)::int FROM hangout_group_members m WHERE m.group_id = g.id) as member_count,
              (active_call.id IS NOT NULL) as has_active_call,
              active_call.id::text as active_call_id,
              cc.access_type as channel_access_type,
              cc.price_usd as channel_price_usd,
              cc.name as channel_name,
              cc.slug as channel_slug,
              gm.role as my_role
       FROM hangout_groups g
       JOIN hangout_group_members gm ON gm.group_id = g.id AND gm.user_id = $1
            AND (gm.is_banned = false OR gm.is_banned IS NULL)
       LEFT JOIN creator_channels cc ON cc.id = g.channel_id
       LEFT JOIN LATERAL (
         SELECT id FROM hangout_video_calls
         WHERE group_id = g.id AND status = 'active'
         ORDER BY created_at DESC LIMIT 1
       ) active_call ON TRUE
       WHERE g.parent_group_id IS NULL
       ORDER BY g.is_main DESC, g.created_at DESC`,
      [user.id]
    );

    // Fetch unread counts from Redis using MGET (single round-trip)
    const redis = getRedis();
    const unreadKeys = rows.map(r => `hangout:unread:${r.id}:${user.id}`);
    const unreadValues = unreadKeys.length > 0
      ? await redis.mget(...unreadKeys).catch(() => unreadKeys.map(() => null))
      : [];

    // Fetch active call cache using MGET (single round-trip, 60s TTL set on startCall)
    const activeCallKeys = rows.map(r => `hangout:active_call:${r.id}`);
    const activeCallValues = activeCallKeys.length > 0
      ? await redis.mget(...activeCallKeys).catch(() => activeCallKeys.map(() => null))
      : [];

    // Attach topics to each top-level group (single query, grouped in JS)
    const topLevelIds = rows.filter(r => !r.parent_group_id).map(r => r.id);
    let topicsMap = {};
    if (topLevelIds.length > 0) {
      const { rows: topicRows } = await query(
        `SELECT id, parent_group_id, name, description, position, is_read_only, is_wall_of_fame
         FROM hangout_groups
         WHERE parent_group_id = ANY($1::int[])
         ORDER BY parent_group_id, position ASC, id ASC`,
        [topLevelIds]
      );
      for (const t of topicRows) {
        if (!topicsMap[t.parent_group_id]) topicsMap[t.parent_group_id] = [];
        topicsMap[t.parent_group_id].push({ id: t.id, name: t.name, description: t.description || '', position: t.position, isReadOnly: !!t.is_read_only, isWallOfFame: !!t.is_wall_of_fame, unreadCount: 0 });
      }
    }

    // Fetch unread counts for topics (single MGET round-trip)
    if (redis) {
      const allTopics = Object.values(topicsMap).flat();
      if (allTopics.length > 0) {
        const topicUnreadKeys = allTopics.map(t => `hangout:unread:${t.id}:${user.id}`);
        const topicUnreadValues = await redis.mget(...topicUnreadKeys).catch(() => topicUnreadKeys.map(() => null));
        allTopics.forEach((t, i) => {
          t.unreadCount = parseInt(topicUnreadValues[i], 10) || 0;
        });
      }
    }

    const groups = rows.map((r, i) => {
      // Parse cached active call (if present, skip DB-computed value)
      let hasActiveCall = r.has_active_call;
      let activeCallId = r.active_call_id;
      if (activeCallValues[i]) {
        try {
          const cached = JSON.parse(activeCallValues[i]);
          hasActiveCall = true;
          activeCallId = cached.id ? String(cached.id) : activeCallId;
        } catch {
          // cache parse failure — fall back to DB-computed value
        }
      }
      return {
        id: r.id,
        name: r.name,
        description: r.description,
        avatarUrl: r.avatar_url,
        creatorId: r.creator_id,
        isMain: r.is_main,
        isWallOfFame: r.is_wall_of_fame,
        isPublic: r.is_public,
        accessLevel: r.access_level || 'public',
        maxMembers: r.max_members,
        memberCount: r.member_count,
        createdAt: r.created_at,
        hasActiveCall,
        activeCallId,
        lastMessage: null,
        unreadCount: parseInt(unreadValues[i], 10) || 0,
        feedVisibility: r.feed_visibility || 'public',
        isReadOnly: !!r.is_read_only,
        slowModeSeconds: r.slow_mode_seconds || 0,
        tags: r.tags || [],
        rules: r.rules || null,
        telegramChatId: r.telegram_chat_id || null,
        // FIX 12: telegram_invite_link must not be exposed in the group list response
        isPaid: !!r.is_paid,
        priceUsd: Number(r.price_usd) || 0,
        channelId: r.channel_id || null,
        channelAccessType: r.channel_access_type || null,
        channelPriceUsd: r.channel_price_usd != null ? Number(r.channel_price_usd) : null,
        channelName: r.channel_name || null,
        channelSlug: r.channel_slug || null,
        myRole: r.my_role || 'member',
        topics: topicsMap[r.id] || [],
      };
    });

    return res.json({ success: true, groups });
  } catch (err) {
    logger.error('listGroups error', err);
    return res.status(500).json({ error: 'Failed to load groups' });
  }
};

// POST /api/webapp/hangouts/groups
const createGroup = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const { name, description = '', accessLevel = 'public', isPaid = false, priceUsd = 0, rules, channelId: rawChannelId } = req.body;
  const safeAccessLevel = ['public', 'free', 'exclusive'].includes(accessLevel) ? accessLevel : 'public';
  // public → anyone joins freely; free/exclusive → invite/subscription gate
  const derivedIsPublic = safeAccessLevel === 'public';

  if (!name?.trim()) return res.status(400).json({ error: 'Group name is required' });

  try {
    const { assertCleanText } = require('../../../services/contentModerationFilter');
    assertCleanText(name, 'name');
    assertCleanText(description, 'description');
    assertCleanText(rules, 'rules');
  } catch (err) {
    if (err.code === 'FORBIDDEN_CONTENT') {
      return res.status(400).json({ error: err.message, code: err.code, field: err.field, categories: err.categories });
    }
    throw err;
  }

  const sanitizedRules = rules ? String(rules).trim().slice(0, 1000) || null : null;
  const channelId = rawChannelId ? parseInt(rawChannelId, 10) : null;

  try {
    // If linking to a channel, validate it first — pricing rules come from the channel
    let linkedChannel = null;
    if (channelId && Number.isFinite(channelId)) {
      const chRes = await query(
        `SELECT id, creator_id, access_type, price_usd, is_active, hangout_group_id FROM creator_channels WHERE id = $1`,
        [channelId]
      );
      if (!chRes.rows.length || !chRes.rows[0].is_active) {
        return res.status(404).json({ error: 'Channel not found' });
      }
      if (String(chRes.rows[0].creator_id) !== String(user.id)) {
        return res.status(403).json({ error: 'You do not own that channel' });
      }
      if (chRes.rows[0].hangout_group_id !== null) {
        return res.status(409).json({ error: 'That channel is already linked to a hangout group' });
      }
      linkedChannel = chRes.rows[0];
    }

    // Standalone hangout price (creator-set monthly fee): $0.99 to $999.99 for paid
    let sanitizedPrice = 0;
    if (!linkedChannel && isPaid) {
      const parsedPrice = Number(priceUsd);
      if (!Number.isFinite(parsedPrice) || parsedPrice < 0.99 || parsedPrice > 999.99) {
        return res.status(400).json({ error: 'Paid hangout price must be between $0.99 and $999.99' });
      }
      sanitizedPrice = Math.round(parsedPrice * 100) / 100;
    }
    // Linked hangouts inherit channel pricing — don't store redundant price
    const finalIsPaid = linkedChannel ? false : !!isPaid;
    const finalPrice = linkedChannel ? 0 : sanitizedPrice;

    const createClient = await getClient();
    let group;
    let newMembersTopicId = null;
    try {
      await createClient.query('BEGIN');

      // Hangout creation is open to all authenticated users
      const { rows } = await createClient.query(
        `INSERT INTO hangout_groups (name, description, creator_id, is_main, is_public, access_level, max_members, rules, is_paid, price_usd)
         VALUES ($1, $2, $3, false, $4, $5, 200000, $6, $7, $8)
         RETURNING *`,
        [name.trim().slice(0, 100), description.trim().slice(0, 500), user.id, derivedIsPublic, safeAccessLevel, sanitizedRules, finalIsPaid, finalPrice]
      );
      group = rows[0];

      // Add creator as owner
      await createClient.query(
        `INSERT INTO hangout_group_members (group_id, user_id, role)
         VALUES ($1, $2, 'owner')`,
        [group.id, user.id]
      );

      // Seed default topics for every new hangout
      const topicDefs = [
        { name: 'General',      description: 'General discussion',                              position: 0, is_read_only: false, is_wall_of_fame: false },
        { name: 'New Members',  description: 'Welcome new members!',                            position: 1, is_read_only: false, is_wall_of_fame: false },
        { name: 'PNP Media',    description: 'Share media and content',                         position: 2, is_read_only: false, is_wall_of_fame: false },
      ];
      for (const td of topicDefs) {
        const { rows: tRows } = await createClient.query(
          `INSERT INTO hangout_groups (name, description, creator_id, is_main, is_public, max_members, parent_group_id, position, is_read_only, is_wall_of_fame)
           VALUES ($1, $2, $3, false, true, 200000, $4, $5, $6, $7)
           RETURNING id`,
          [td.name, td.description, user.id, group.id, td.position, td.is_read_only, td.is_wall_of_fame]
        );
        const topicId = tRows[0].id;
        await createClient.query(
          `INSERT INTO hangout_group_members (group_id, user_id, role) VALUES ($1, $2, 'owner')`,
          [topicId, user.id]
        );
        if (td.name === 'New Members') newMembersTopicId = topicId;
      }

      await createClient.query('COMMIT');
    } catch (txErr) {
      await createClient.query('ROLLBACK');
      throw txErr;
    } finally {
      createClient.release();
    }

    // Link to channel if requested (update both FKs — outside the limit-check tx)
    if (linkedChannel) {
      await Promise.all([
        query(`UPDATE hangout_groups SET channel_id = $1 WHERE id = $2`, [channelId, group.id]),
        query(`UPDATE creator_channels SET hangout_group_id = $1 WHERE id = $2`, [group.id, channelId]),
      ]);
      group.channel_id = channelId;
    }

    // Eagerly create Matrix room so it's ready when the user opens chat
    try {
      const userRow = await query(
        `SELECT id, telegram, username, first_name, matrix_user_id, matrix_access_token
         FROM users WHERE id = $1 AND is_deleted = false`,
        [user.id]
      );
      if (userRow.rows[0]) {
        await matrixService.getOrCreateHangoutRoom(group.id, userRow.rows[0], group.name);
      }
    } catch (matrixErr) {
      logger.warn('createGroup: Matrix room creation failed (will retry on first chat open)', { groupId: group.id, error: matrixErr.message });
    }

    // Send system welcome message to the New Members topic (fire-and-forget)
    sendHangoutWelcome(newMembersTopicId, group.name, group.rules, user.id, user.firstName || user.first_name || user.username);

    return res.json({
      success: true,
      group: {
        id: group.id,
        name: group.name,
        description: group.description,
        avatarUrl: group.avatar_url,
        creatorId: group.creator_id,
        isMain: group.is_main,
        isPublic: group.is_public,
        accessLevel: group.access_level || 'public',
        maxMembers: group.max_members,
        memberCount: 1,
        createdAt: group.created_at,
        hasActiveCall: false,
        activeCallId: null,
        telegramChatId: null,
        telegramInviteLink: null,
        rules: group.rules || null,
        channelId: group.channel_id || null,
      },
    });
  } catch (err) {
    logger.error('createGroup error', err);
    return res.status(500).json({ error: 'Failed to create group' });
  }
};

// GET /api/webapp/hangouts/groups/:id
const getGroup = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    // Auto-join main group if not already a member
    await ensureMainGroupMembership(user.id);
    await ensureLanguageGroupMembership(user.id, user.language);
    // Single LATERAL JOIN replaces correlated subquery for active call lookup.
    // video_calls (legacy JaaS table) removed — hangout_video_calls is the only active table.
    const { rows: groupRows } = await query(
      `SELECT g.*,
              g.slow_mode_seconds, g.is_read_only, g.allow_media, g.allow_member_invites,
              g.auto_delete_hours, g.tags, g.invite_code, g.channel_id,
              (SELECT COUNT(*)::int FROM hangout_group_members m WHERE m.group_id = g.id) as member_count,
              (hvc.id IS NOT NULL) as has_active_call,
              hvc.id::text as active_call_id,
              cc.access_type as channel_access_type,
              cc.price_usd as channel_price_usd,
              cc.name as channel_name,
              cc.slug as channel_slug
       FROM hangout_groups g
       LEFT JOIN creator_channels cc ON cc.id = g.channel_id
       LEFT JOIN LATERAL (
         SELECT id FROM hangout_video_calls
         WHERE group_id = g.id AND status = 'active'
         ORDER BY created_at DESC LIMIT 1
       ) hvc ON TRUE
       WHERE g.id = $1`,
      [groupId]
    );

    if (groupRows.length === 0) return res.status(404).json({ error: 'Group not found' });

    const g = groupRows[0];

    // Superadmin and group creator always have full access — no membership gate
    const isAdminBypass = user.role === 'admin' || user.role === 'superadmin';
    const isCreatorBypass = g.creator_id && String(g.creator_id) === String(user.id);
    // Also check parent creator (for topic sub-groups where creator_id propagates)
    let isParentCreatorBypass = false;
    if (!isAdminBypass && !isCreatorBypass && g.parent_group_id) {
      const { rows: parentRows } = await query(
        'SELECT creator_id FROM hangout_groups WHERE id = $1',
        [g.parent_group_id]
      );
      isParentCreatorBypass = parentRows.length > 0 && String(parentRows[0].creator_id) === String(user.id);
    }
    const bypassMembershipGate = isAdminBypass || isCreatorBypass || isParentCreatorBypass;

    const member = bypassMembershipGate ? true : await isMember(groupId, user.id);

    // Non-members cannot view private groups
    if (!g.is_public && !member) {
      return res.status(403).json({ error: 'This group is invite-only' });
    }

    // Non-members of public groups get basic info only — no member moderation state
    let members = [];
    if (member) {
      const { rows: memberRows } = await query(
        `SELECT gm.user_id, gm.role, gm.joined_at, gm.is_muted, gm.muted_until, gm.is_banned, gm.notification_mode,
                u.username, u.first_name, u.photo_file_id as photo_url
         FROM hangout_group_members gm
         JOIN users u ON u.id = gm.user_id
         WHERE gm.group_id = $1
         ORDER BY gm.role = 'owner' DESC, gm.role = 'moderator' DESC, gm.joined_at ASC
         LIMIT 100`,
        [groupId]
      );
      members = memberRows;
    }

    // Fetch topics for this group (child groups)
    const { rows: topicRows } = await query(
      `SELECT id, name, description, position, is_read_only, is_wall_of_fame
       FROM hangout_groups
       WHERE parent_group_id = $1
       ORDER BY position ASC, id ASC`,
      [groupId]
    );
    const topics = topicRows.map(t => ({ id: t.id, name: t.name, description: t.description || '', position: t.position, isReadOnly: !!t.is_read_only, isWallOfFame: !!t.is_wall_of_fame }));

    // Fetch caller's first_topic_visit_done flag (defaults true for pre-existing groups without topics)
    const { rows: myMemberRows } = await query(
      `SELECT first_topic_visit_done FROM hangout_group_members WHERE group_id = $1 AND user_id = $2`,
      [groupId, String(user.id)]
    );
    const firstTopicVisitDone = myMemberRows[0]?.first_topic_visit_done ?? true;

    return res.json({
      success: true,
      group: {
        id: g.id,
        name: g.name,
        description: g.description,
        avatarUrl: g.avatar_url,
        creatorId: g.creator_id,
        isMain: g.is_main,
        isPublic: g.is_public,
        accessLevel: g.access_level || 'public',
        maxMembers: g.max_members,
        memberCount: g.member_count,
        createdAt: g.created_at,
        hasActiveCall: g.has_active_call,
        activeCallId: g.active_call_id,
        slowModeSeconds: g.slow_mode_seconds,
        isReadOnly: g.is_read_only,
        allowMedia: g.allow_media,
        allowMemberInvites: g.allow_member_invites,
        autoDeleteHours: g.auto_delete_hours,
        tags: g.tags || [],
        inviteCode: member ? g.invite_code : null,
        feedVisibility: g.feed_visibility || 'public',
        telegramChatId: g.telegram_chat_id || null,
        isPaid: !!g.is_paid,
        priceUsd: Number(g.price_usd) || 0,
        rules: g.rules || null,
        channelId: g.channel_id || null,
        channelAccessType: g.channel_access_type || null,
        channelPriceUsd: g.channel_price_usd != null ? Number(g.channel_price_usd) : null,
        channelName: g.channel_name || null,
        channelSlug: g.channel_slug || null,
        topics,
        firstTopicVisitDone: member ? firstTopicVisitDone : true,
      },
      isMember: member,
      members: member ? members.map(m => ({ ...m, photo_url: isValidPhotoUrl(m.photo_url) ? m.photo_url : null })) : [],
    });
  } catch (err) {
    logger.error('getGroup error', err);
    return res.status(500).json({ error: 'Failed to load group' });
  }
};

// GET /api/webapp/hangouts/groups/:id/public
// Anonymous read of PUBLIC group metadata (name, description, avatar, topics).
// No session required — used by Main Stage guest mode to render the topic strip.
const getPublicGroup = async (req, res) => {
  const groupId = parseInt(req.params.id);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    const { rows } = await query(
      `SELECT id, name, description, avatar_url, is_public, is_main,
              (SELECT COUNT(*)::int FROM hangout_group_members m WHERE m.group_id = hangout_groups.id) AS member_count
         FROM hangout_groups
        WHERE id = $1 AND parent_group_id IS NULL`,
      [groupId]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Group not found' });
    const g = rows[0];
    if (!g.is_public) return res.status(403).json({ error: 'This group is invite-only' });

    const { rows: topicRows } = await query(
      `SELECT id, name, description, position, is_read_only, is_wall_of_fame
         FROM hangout_groups
        WHERE parent_group_id = $1
        ORDER BY position ASC, id ASC`,
      [groupId]
    );

    return res.json({
      success: true,
      group: {
        id: g.id,
        name: g.name,
        description: g.description,
        avatarUrl: g.avatar_url,
        isMain: g.is_main,
        isPublic: true,
        memberCount: g.member_count,
        topics: topicRows.map(t => ({
          id: t.id,
          name: t.name,
          description: t.description || '',
          position: t.position,
          isReadOnly: !!t.is_read_only,
          isWallOfFame: !!t.is_wall_of_fame,
        })),
      },
    });
  } catch (err) {
    logger.error('getPublicGroup error', err);
    return res.status(500).json({ error: 'Failed to load group' });
  }
};

// POST /api/webapp/hangouts/groups/:id/join
const joinGroup = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    const { rows } = await query(
      `SELECT g.*, cc.access_type as channel_access_type, cc.price_usd as channel_price_usd, cc.creator_id as channel_creator_id
       FROM hangout_groups g
       LEFT JOIN creator_channels cc ON cc.id = g.channel_id
       WHERE g.id = $1`,
      [groupId]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Group not found' });

    const group = rows[0];
    const isOwner = String(group.creator_id) === String(user.id);

    // Exclusive hangouts require an active creator subscription to join.
    if (group.access_level === 'exclusive' && !isOwner && !isPrimeCoFounderHangout(groupId, group.parent_group_id)) {
      const { rows: subRows } = await query(
        `SELECT 1 FROM creator_subscriptions cs
         WHERE cs.subscriber_id = $1 AND cs.creator_id = $2
           AND cs.status = 'active'
           AND (cs.expires_at IS NULL OR cs.expires_at > NOW())`,
        [user.id, group.creator_id]
      );
      if (!subRows.length) {
        return res.status(402).json({
          error: 'Creator subscription required',
          errorEs: 'Debes suscribirte al creator para unirte',
          message: 'This exclusive hangout is only accessible to subscribers of this creator.',
          requiresCreatorSub: true,
          creatorId: group.creator_id,
        });
      }
    }

    // Private (free/invite-only) hangouts block direct joins — EXCEPT PRIME co-founder hangout 719
    // which gates by entitlement rather than invite. PRIME members self-join;
    // non-PRIME get a 402 from the entitlement check below instead of a 403.
    if (!group.is_public && !isOwner && !isPrimeCoFounderHangout(groupId, group.parent_group_id)) {
      return res.status(403).json({ error: 'This group is invite-only' });
    }

    // Access gate — channel-linked hangouts use channel access rules; standalone use is_paid
    if (!isOwner) {
      // PRIME co-founder hangout (Santino's #719, plus child topics):
      // PRIME monthly-and-up only. Trials + week passes do NOT qualify.
      if (isPrimeCoFounderHangout(groupId, group.parent_group_id)) {
        const EntitlementAccessService = require('../../../services/entitlementAccessService');
        const qualifies = await EntitlementAccessService.hasQualifyingPrimeEntitlement(user.id);
        if (!qualifies) {
          return res.status(402).json({
            error: 'PRIME membership required',
            errorEs: 'Se requiere membresía PRIME',
            message: 'This hangout is for active PRIME monthly members and above. Trials and week passes do not qualify.',
            messageEs: 'Este hangout es para miembros PRIME mensuales activos y superiores. Las pruebas y pases semanales no califican.',
            requiresPrime: true,
            subscribeUrl: '/subscribe',
            groupName: group.name,
          });
        }
      }

      if (group.channel_id) {
        // Channel-linked: delegate to checkChannelAccess
        const { checkChannelAccess } = require('../../../services/accessService');
        const channelObj = {
          id: group.channel_id,
          access_type: group.channel_access_type || 'free',
          price_usd: group.channel_price_usd || 0,
          creator_id: group.channel_creator_id || group.creator_id,
        };
        const access = await checkChannelAccess(user.id, channelObj);
        if (!access.allowed) {
          return res.status(402).json({
            error: 'Access required',
            accessType: access.accessType || channelObj.access_type,
            requiresPayment: access.requiresPayment || false,
            priceUsd: access.priceUsd ?? Number(channelObj.price_usd),
            groupName: group.name,
            channelId: group.channel_id,
          });
        }
      } else if (group.is_paid && Number(group.price_usd) > 0) {
        // Standalone paid hangout — check membership (paid = already in members table)
        const { rows: existingMember } = await query(
          'SELECT 1 FROM hangout_group_members WHERE group_id=$1 AND user_id=$2 AND is_banned = false',
          [groupId, user.id]
        );
        if (existingMember.length === 0) {
          return res.status(402).json({
            error: 'Payment required',
            isPaid: true,
            priceUsd: Number(group.price_usd),
            groupName: group.name,
          });
        }
      }
    }

    // Ban check
    const { rows: banCheck } = await query(
      'SELECT is_banned FROM hangout_group_members WHERE group_id=$1 AND user_id=$2 AND is_banned = true',
      [groupId, user.id]
    );
    if (banCheck.length > 0) return res.status(403).json({ error: 'You are banned from this group' });

    // Block check: creator blocked joiner OR joiner blocked creator
    if (group.creator_id && String(group.creator_id) !== String(user.id)) {
      const [blockedByCreator, blockedByUser] = await Promise.all([
        BlockedUser.isBlocked(group.creator_id, user.id),
        BlockedUser.isBlocked(user.id, group.creator_id),
      ]);
      if (blockedByCreator || blockedByUser) {
        return res.status(403).json({ error: 'Cannot join this group' });
      }
    }

    // Serialise concurrent joins with a row lock to prevent capacity overshoot
    const txClient = await getClient();
    try {
      await txClient.query('BEGIN');
      const { rows: lockedGroup } = await txClient.query(
        'SELECT id, max_members FROM hangout_groups WHERE id = $1 FOR UPDATE',
        [groupId]
      );
      if (!lockedGroup[0]) {
        await txClient.query('ROLLBACK');
        return res.status(404).json({ error: 'Group not found' });
      }
      const { rows: [{ count }] } = await txClient.query(
        'SELECT COUNT(*)::int AS count FROM hangout_group_members WHERE group_id = $1 AND (is_banned = false OR is_banned IS NULL)',
        [groupId]
      );
      const { rows: alreadyMember } = await txClient.query(
        'SELECT 1 FROM hangout_group_members WHERE group_id=$1 AND user_id=$2',
        [groupId, user.id]
      );
      if (alreadyMember.length === 0 && count >= lockedGroup[0].max_members) {
        await txClient.query('ROLLBACK');
        return res.status(409).json({ error: 'Group is full' });
      }
      await txClient.query(
        `INSERT INTO hangout_group_members (group_id, user_id, role)
         VALUES ($1, $2, 'member') ON CONFLICT (group_id, user_id) DO NOTHING`,
        [groupId, user.id]
      );
      // Auto-join all topics (child groups) of this group
      await txClient.query(
        `INSERT INTO hangout_group_members (group_id, user_id, role)
         SELECT id, $1, 'member'
         FROM hangout_groups
         WHERE parent_group_id = $2
         ON CONFLICT (group_id, user_id) DO NOTHING`,
        [String(user.id), groupId]
      );
      await txClient.query('COMMIT');
    } catch (txErr) {
      await txClient.query('ROLLBACK').catch(() => {});
      throw txErr;
    } finally {
      txClient.release();
    }

    // Touch activity timestamp
    await query('UPDATE hangout_groups SET last_activity_at = NOW() WHERE id = $1', [groupId]);

    // Notify group creator about new member
    if (group.creator_id && String(group.creator_id) !== String(user.id)) {
      NotificationEmitter.emit({
        type: 'group_join', category: 'hangouts', priority: 'normal',
        actorId: user.id, targetUserId: group.creator_id,
        entityType: 'group', entityId: String(groupId),
        message: `${user.firstName || user.first_name || user.username} joined ${group.name}`,
        metadata: { groupName: group.name },
      });
    }

    // Sync Matrix room membership — fire-and-forget (non-blocking, non-fatal)
    matrixService.inviteToHangoutRoom(groupId, {
      id:                  user.id,
      telegram:            user.telegram || String(user.id),
      username:            user.username || null,
      first_name:          user.firstName || user.first_name || null,
      matrix_user_id:      user.matrix_user_id      || null,
      matrix_access_token: user.matrix_access_token || null,
      matrix_device_id:    user.matrix_device_id    || null,
    }).catch((matrixErr) => {
      logger.error(`[Matrix] joinGroup sync failed for user ${user.id} / group ${groupId}`, { error: matrixErr.message, groupId, userId: user.id });
    });

    return res.json({ success: true });
  } catch (err) {
    logger.error('joinGroup error', err);
    return res.status(500).json({ error: 'Failed to join group' });
  }
};

// POST /api/webapp/hangouts/groups/:id/leave
const leaveGroup = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    // Can't leave the main community group
    const { rows } = await query('SELECT is_main, is_public FROM hangout_groups WHERE id=$1', [groupId]);
    if (rows.length === 0) return res.status(404).json({ error: 'Group not found' });
    if (rows[0].is_main) return res.status(400).json({ error: 'Cannot leave the main community group' });

    // Check membership and ban status before deleting
    const { rows: memberRows } = await query(
      `SELECT is_banned FROM hangout_group_members WHERE group_id=$1 AND user_id=$2`,
      [groupId, user.id]
    );
    if (memberRows.length === 0) return res.status(404).json({ error: 'Not a member' });
    if (memberRows[0].is_banned) return res.status(403).json({ error: 'Banned members cannot leave. Contact the group owner.' });

    await query(
      `DELETE FROM hangout_group_members
       WHERE user_id = $1
         AND group_id IN (
           SELECT id FROM hangout_groups WHERE id = $2 OR parent_group_id = $2
         )`,
      [user.id, groupId]
    );

    // Sync Matrix room membership — fire-and-forget (non-blocking, non-fatal)
    matrixService.removeFromHangoutRoom(groupId, {
      id:             user.id,
      matrix_user_id: user.matrix_user_id || null,
    }).catch((matrixErr) => {
      logger.error(`[Matrix] leaveGroup sync failed for user ${user.id} / group ${groupId}`, { error: matrixErr.message, groupId, userId: user.id });
    });

    return res.json({ success: true });
  } catch (err) {
    logger.error('leaveGroup error', err);
    return res.status(500).json({ error: 'Failed to leave group' });
  }
};

// DELETE /api/webapp/hangouts/groups/:id
const deleteGroup = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    const { rows } = await query('SELECT * FROM hangout_groups WHERE id=$1', [groupId]);
    if (rows.length === 0) return res.status(404).json({ error: 'Group not found' });
    if (rows[0].is_main) return res.status(400).json({ error: 'Cannot delete the main community group' });
    if (rows[0].parent_group_id !== null) {
      return res.status(400).json({ error: 'Use DELETE /groups/:parentId/topics/:topicId to remove a topic' });
    }
    const isAdminUser = user.role === 'admin' || user.role === 'superadmin';
    if (!isAdminUser && rows[0].creator_id !== String(user.id)) {
      return res.status(403).json({ error: 'Only the creator can delete this group' });
    }

    // End active calls (both legacy and new tables)
    await query(
      `UPDATE video_calls SET is_active=false, ended_at=NOW() WHERE group_id=$1 AND is_active=true`,
      [groupId]
    );
    await query(
      `UPDATE hangout_video_calls SET status='ended', ended_at=NOW() WHERE group_id=$1 AND status='active'`,
      [groupId]
    );

    // HG-HIGH-01: Notify all sockets in the hangout room before deleting so
    // clients can show the closed state and leave the room cleanly.
    try {
      const _deleteIo = req.app.get('io');
      if (_deleteIo) {
        _deleteIo.to(`hangout:${groupId}`).emit('hangout:closed', {
          groupId,
          reason: 'deleted',
        });
        // Force all sockets to leave the room so no one remains in a ghost room.
        const _deleteSockets = await _deleteIo.in(`hangout:${groupId}`).fetchSockets();
        for (const _deleteSock of _deleteSockets) {
          _deleteSock.leave(`hangout:${groupId}`);
        }
      }
    } catch (_deleteEmitErr) {
      logger.warn('deleteGroup: failed to emit hangout:closed', { groupId, error: _deleteEmitErr.message });
    }

    // Clean up chat messages for this group and all its topic sub-groups
    await query(
      `DELETE FROM chat_messages WHERE room = ANY(
         SELECT 'hangout:'||id::text FROM hangout_groups WHERE id = $1 OR parent_group_id = $1
       )`,
      [groupId]
    );

    // Delete group (cascade deletes members, participants, join requests)
    await query('DELETE FROM hangout_groups WHERE id=$1', [groupId]);

    return res.json({ success: true });
  } catch (err) {
    logger.error('deleteGroup error', err);
    return res.status(500).json({ error: 'Failed to delete group' });
  }
};

// PATCH /api/webapp/hangouts/groups/:id
const updateGroup = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    const { rows: groupRows } = await query('SELECT * FROM hangout_groups WHERE id=$1', [groupId]);
    if (groupRows.length === 0) return res.status(404).json({ error: 'Group not found' });
    const group = groupRows[0];

    if (group.is_main) return res.status(400).json({ error: 'Cannot modify the main community group' });
    if (group.parent_group_id !== null) {
      return res.status(400).json({ error: 'Use PATCH /groups/:parentId/topics/:topicId to update a topic' });
    }

    // Only creator/owner can update group details
    const { rows: memberRows } = await query(
      `SELECT role FROM hangout_group_members WHERE group_id=$1 AND user_id=$2`,
      [groupId, user.id]
    );
    if (memberRows.length === 0) return res.status(403).json({ error: 'Not a member of this group' });
    const role = memberRows[0].role;
    if (role !== 'owner' && String(group.creator_id) !== String(user.id)) {
      return res.status(403).json({ error: 'Only the group owner can update group details' });
    }

    const { name, description, is_public, is_paid, price_usd } = req.body;

    try {
      const { assertCleanText } = require('../../../services/contentModerationFilter');
      if (name !== undefined) assertCleanText(name, 'name');
      if (description !== undefined) assertCleanText(description, 'description');
      if (req.body.rules !== undefined) assertCleanText(req.body.rules, 'rules');
    } catch (err) {
      if (err.code === 'FORBIDDEN_CONTENT') {
        return res.status(400).json({ error: err.message, code: err.code, field: err.field, categories: err.categories });
      }
      throw err;
    }

    // Build update dynamically — only touch provided fields
    const updates = [];
    const values = [];
    let idx = 1;

    if (name !== undefined) {
      const trimmed = String(name).trim();
      if (!trimmed) return res.status(400).json({ error: 'Group name cannot be empty' });
      if (trimmed.length > 100) return res.status(400).json({ error: 'Name must be 100 characters or fewer' });
      updates.push(`name = $${idx++}`);
      values.push(trimmed);
    }

    if (description !== undefined) {
      const trimmed = String(description).trim().slice(0, 500);
      updates.push(`description = $${idx++}`);
      values.push(trimmed);
    }

    if (is_public !== undefined) {
      updates.push(`is_public = $${idx++}`);
      values.push(is_public === true || is_public === 'true');
    }

    if (is_paid !== undefined) {
      updates.push(`is_paid = $${idx++}`);
      values.push(is_paid === true || is_paid === 'true');
    }

    if (price_usd !== undefined) {
      const parsed = Number(price_usd);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 999.99) {
        return res.status(400).json({ error: 'Hangout price must be between $0 and $999.99' });
      }
      updates.push(`price_usd = $${idx++}`);
      values.push(Math.round(parsed * 100) / 100);
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'No valid fields provided for update' });
    }

    updates.push(`updated_at = NOW()`);
    values.push(groupId);

    const { rows } = await query(
      `UPDATE hangout_groups SET ${updates.join(', ')} WHERE id = $${idx} RETURNING *`,
      values
    );

    const g = rows[0];
    return res.json({
      success: true,
      group: {
        id: g.id,
        name: g.name,
        description: g.description,
        avatarUrl: g.avatar_url,
        creatorId: g.creator_id,
        isMain: g.is_main,
        isPublic: g.is_public,
        maxMembers: g.max_members,
        createdAt: g.created_at,
        updatedAt: g.updated_at,
        isPaid: !!g.is_paid,
        priceUsd: Number(g.price_usd) || 0,
      },
    });
  } catch (err) {
    logger.error('updateGroup error', err);
    return res.status(500).json({ error: 'Failed to update group' });
  }
};

// POST /api/webapp/hangouts/groups/:id/avatar
const updateGroupAvatar = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  if (!req.file) return res.status(400).json({ error: 'No image file uploaded' });

  try {
    const { rows: groupRows } = await query('SELECT * FROM hangout_groups WHERE id=$1', [groupId]);
    if (groupRows.length === 0) return res.status(404).json({ error: 'Group not found' });
    const group = groupRows[0];

    if (group.is_main) return res.status(400).json({ error: 'Cannot modify the main community group' });

    // Only creator/owner can update avatar
    const { rows: memberRows } = await query(
      `SELECT role FROM hangout_group_members WHERE group_id=$1 AND user_id=$2`,
      [groupId, user.id]
    );
    if (memberRows.length === 0) return res.status(403).json({ error: 'Not a member of this group' });
    const role = memberRows[0].role;
    if (role !== 'owner' && String(group.creator_id) !== String(user.id)) {
      return res.status(403).json({ error: 'Only the group owner can update the group avatar' });
    }

    const filename = `group-${groupId}-${Date.now()}.webp`;
    const uploadDir = path.join(__dirname, '../../../../../public/uploads/hangouts/avatars');
    const filePath = path.join(uploadDir, filename);
    const relativeUrl = `/uploads/hangouts/avatars/${filename}`;

    await fs.mkdir(uploadDir, { recursive: true });

    // Process with sharp: resize to 400x400, convert to WebP
    await sharp(req.file.buffer)
      .resize(400, 400, { fit: 'cover', position: 'centre' })
      .webp({ quality: 85 })
      .toFile(filePath);

    await query(
      'UPDATE hangout_groups SET avatar_url=$1, updated_at=NOW() WHERE id=$2',
      [relativeUrl, groupId]
    );

    return res.json({ success: true, avatarUrl: relativeUrl });
  } catch (err) {
    logger.error('updateGroupAvatar error', err);
    return res.status(500).json({ error: 'Failed to update group avatar' });
  }
};

// POST /api/webapp/hangouts/groups/:id/kick
const kickMember = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  const { userId: targetUserId } = req.body;
  if (!targetUserId) return res.status(400).json({ error: 'userId is required' });

  try {
    const { rows: groupRows } = await query('SELECT * FROM hangout_groups WHERE id=$1', [groupId]);
    if (groupRows.length === 0) return res.status(404).json({ error: 'Group not found' });
    const group = groupRows[0];

    if (group.is_main) return res.status(400).json({ error: 'Cannot kick members from the main community group' });

    // Owner or admin can kick (admin cannot kick other admins or owner)
    const { rows: callerRows } = await query(
      `SELECT role FROM hangout_group_members WHERE group_id=$1 AND user_id=$2`,
      [groupId, String(user.id)]
    );
    if (callerRows.length === 0) return res.status(403).json({ error: 'Not a member of this group' });
    const callerRole = callerRows[0].role;
    if (callerRole !== 'owner' && callerRole !== 'admin' && user.role !== 'admin' && user.role !== 'superadmin') {
      return res.status(403).json({ error: 'Only owner or admin can kick members' });
    }

    // Cannot kick yourself
    if (String(targetUserId) === String(user.id)) {
      return res.status(400).json({ error: 'You cannot kick yourself — use leave instead' });
    }

    // Confirm target is actually a member
    const { rows: targetRows } = await query(
      `SELECT role FROM hangout_group_members WHERE group_id=$1 AND user_id=$2`,
      [groupId, String(targetUserId)]
    );
    if (targetRows.length === 0) return res.status(404).json({ error: 'User is not a member of this group' });
    const targetRole = targetRows[0].role;
    if (targetRole === 'owner') return res.status(403).json({ error: 'Cannot kick the group owner' });
    if (callerRole === 'admin' && (targetRole === 'admin' || targetRole === 'owner')) {
      return res.status(403).json({ error: 'Admins cannot kick other admins or the owner' });
    }

    await query(
      `DELETE FROM hangout_group_members
       WHERE user_id = $1
         AND group_id IN (
           SELECT id FROM hangout_groups WHERE id = $2 OR parent_group_id = $2
         )`,
      [targetUserId, groupId]
    );

    auditModeration(groupId, user.id, targetUserId, 'kick', req.body.reason || null, null);

    // Sync Matrix room membership — fire-and-forget (non-blocking, non-fatal)
    matrixService.removeFromHangoutRoom(groupId, {
      id: targetUserId,
      matrix_user_id: null,
    }).catch((matrixErr) => {
      logger.warn(`[Matrix] kickMember sync failed for user ${targetUserId} / group ${groupId}: ${matrixErr.message}`);
    });

    return res.json({ success: true });
  } catch (err) {
    logger.error('kickMember error', err);
    return res.status(500).json({ error: 'Failed to kick member' });
  }
};

// POST /api/webapp/hangouts/groups/:id/members/:userId/role
const updateMemberRole = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  const targetUserId = req.params.userId;
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });
  if (!targetUserId) return res.status(400).json({ error: 'Invalid target user ID' });

  const { role: newRole } = req.body;
  const ALLOWED_ROLES = ['admin', 'moderator', 'member'];
  if (!ALLOWED_ROLES.includes(newRole)) {
    return res.status(400).json({ error: `Role must be one of: ${ALLOWED_ROLES.join(', ')}` });
  }

  try {
    const { rows: groupRows } = await query('SELECT * FROM hangout_groups WHERE id=$1', [groupId]);
    if (groupRows.length === 0) return res.status(404).json({ error: 'Group not found' });
    const group = groupRows[0];

    // Only creator/owner can change roles
    const { rows: actorRows } = await query(
      `SELECT role FROM hangout_group_members WHERE group_id=$1 AND user_id=$2`,
      [groupId, user.id]
    );
    if (actorRows.length === 0) return res.status(403).json({ error: 'Not a member of this group' });
    const actorRole = actorRows[0].role;
    if (actorRole !== 'owner' && String(group.creator_id) !== String(user.id)) {
      return res.status(403).json({ error: 'Only the group owner can change member roles' });
    }

    // Cannot change your own role
    if (String(targetUserId) === String(user.id)) {
      return res.status(400).json({ error: 'You cannot change your own role' });
    }

    // Confirm target is a member
    const { rows: targetRows } = await query(
      `SELECT role FROM hangout_group_members WHERE group_id=$1 AND user_id=$2`,
      [groupId, targetUserId]
    );
    if (targetRows.length === 0) return res.status(404).json({ error: 'User is not a member of this group' });

    // Cannot demote the owner role
    if (targetRows[0].role === 'owner') {
      return res.status(403).json({ error: 'Cannot change the role of the group owner' });
    }

    await query(
      `UPDATE hangout_group_members SET role=$1 WHERE group_id=$2 AND user_id=$3`,
      [newRole, groupId, targetUserId]
    );

    return res.json({ success: true, userId: targetUserId, role: newRole });
  } catch (err) {
    logger.error('updateMemberRole error', err);
    return res.status(500).json({ error: 'Failed to update member role' });
  }
};

// GET /api/webapp/hangouts/groups/:id/messages
// Now returns all media fields so clients can render attachments inline.
const getMessages = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  const { cursor } = req.query;

  // Validate cursor format if provided
  if (cursor !== undefined && isNaN(Date.parse(cursor))) {
    return res.status(400).json({ error: 'Invalid cursor format' });
  }

  try {
    // Auto-join main group if not already a member
    await ensureMainGroupMembership(user.id);
    await ensureLanguageGroupMembership(user.id, user.language);

    // Check membership — PRIME co-founder hangouts auto-join qualifying members on first read
    // Creator of the hangout (or its parent topic) always has access regardless of membership table.
    const { rows: [ownerRowGet] } = await query(
      `SELECT 1 FROM hangout_groups h
       WHERE h.id = $1
         AND (h.creator_id = $2
              OR EXISTS (
                SELECT 1 FROM hangout_groups p
                WHERE p.id = h.parent_group_id AND p.creator_id = $2
              ))
       LIMIT 1`,
      [groupId, String(user.id)]
    );
    const isHangoutCreator = !!ownerRowGet;
    const isSuperAdminGet = user.role === 'admin' || user.role === 'superadmin';

    if (!isSuperAdminGet && !isHangoutCreator && !(await isMember(groupId, user.id))) {
      const { rows: [grpInfo] } = await query(
        'SELECT parent_group_id FROM hangout_groups WHERE id = $1', [groupId]
      );
      if (isPrimeCoFounderHangout(groupId, grpInfo?.parent_group_id)) {
        const EntitlementAccessService = require('../../../services/entitlementAccessService');
        const qualifies = await EntitlementAccessService.hasQualifyingPrimeEntitlement(user.id);
        if (!qualifies) {
          return res.status(403).json({ error: 'Not a member of this group' });
        }
        await query(
          `INSERT INTO hangout_group_members (group_id, user_id, role)
           SELECT g.id, $2, 'member' FROM hangout_groups g
           WHERE g.id = COALESCE($3::int, $1) OR g.parent_group_id = COALESCE($3::int, $1)
           ON CONFLICT DO NOTHING`,
          [groupId, user.id, grpInfo?.parent_group_id ?? null]
        );
      } else {
        return res.status(403).json({ error: 'Not a member of this group' });
      }
    }

    // In wellness mode, only permit messages from wellness-flagged hangouts.
    // Admins and hangout creators are exempt — they need access to manage their spaces.
    if (!isSuperAdminGet && !isHangoutCreator && await wellnessModeService.isActive(user.id)) {
      const { rows: [grp] } = await query('SELECT is_wellness FROM hangout_groups WHERE id = COALESCE((SELECT parent_group_id FROM hangout_groups WHERE id = $1 AND parent_group_id IS NOT NULL), $1)', [groupId]);
      if (!grp?.is_wellness) {
        return res.status(403).json({ error: 'Wellness Mode active — only wellness hangouts accessible', code: 'WELLNESS_MODE' });
      }
    }

    const room = `hangout:${groupId}`;
    const { rows } = await query(
      `SELECT cm.id, cm.room, cm.user_id, cm.username, cm.first_name,
              COALESCE(u.photo_file_id, cm.photo_url) as photo_url,
              cm.content, cm.message_type, cm.meta,
              cm.media_url, cm.media_type, cm.media_mime,
              cm.media_thumb_url, cm.media_width, cm.media_height,
              cm.media_metadata, cm.reply_to_id,
              r.first_name AS reply_name, r.username AS reply_username, r.content AS reply_content,
              r.media_type AS reply_media_type, r.message_type AS reply_message_type, r.meta AS reply_meta,
              r.media_thumb_url AS reply_media_thumb_url, r.media_url AS reply_media_url,
              cm.created_at, cm.edited_at, cm.edit_count, cm.is_pinned,
              rxn.reactions
       FROM chat_messages cm
       LEFT JOIN users u ON u.id = cm.user_id
       LEFT JOIN chat_messages r ON r.id = cm.reply_to_id AND r.room = cm.room AND r.is_deleted = false
       LEFT JOIN LATERAL (
         SELECT json_agg(json_build_object(
           'emoji', sub.emoji,
           'count', sub.cnt,
           'users', sub.users
         )) AS reactions
         FROM (
           SELECT emoji, COUNT(*)::int AS cnt, array_agg(cr.user_id) AS users
           FROM chat_message_reactions cr
           WHERE cr.message_id = cm.id
           GROUP BY emoji
         ) sub
       ) rxn ON true
       WHERE cm.room=$1 AND cm.is_deleted=false
         ${cursor ? 'AND cm.created_at < $2' : ''}
       ORDER BY cm.created_at DESC LIMIT 50`,
      cursor ? [room, cursor] : [room]
    );

    const currentUserId = String(user.id);

    // Attach reply_to object, reacted_by_me flag, and clean up helper columns
    for (const msg of rows) {
      if (msg.reply_to_id && (msg.reply_name || msg.reply_username)) {
        msg.reply_to = {
          name: msg.reply_name || msg.reply_username || 'User',
          content: buildReplyPreviewText({
            content: msg.reply_content,
            media_type: msg.reply_media_type,
            message_type: msg.reply_message_type,
            meta: msg.reply_meta,
          }),
          mediaType: msg.reply_media_type || null,
          mediaThumbUrl: msg.reply_media_thumb_url || null,
          mediaUrl: msg.reply_media_url || null,
        };
      }
      delete msg.reply_name; delete msg.reply_username; delete msg.reply_content;
      delete msg.reply_media_type; delete msg.reply_message_type; delete msg.reply_meta;
      delete msg.reply_media_thumb_url; delete msg.reply_media_url;

      if (Array.isArray(msg.reactions)) {
        msg.reactions = msg.reactions.map((r) => ({
          emoji: r.emoji,
          count: r.count,
          users: Array.isArray(r.users) ? r.users.map(String) : [],
          reacted_by_me: Array.isArray(r.users) && r.users.map(String).includes(currentUserId),
        }));
      } else {
        msg.reactions = [];
      }
    }

    return res.json({ success: true, messages: rows.reverse().map(normalizeMessage) });
  } catch (err) {
    logger.error('getMessages error', err);
    return res.status(500).json({ error: 'Failed to load messages' });
  }
};

// POST /api/webapp/hangouts/groups/:id/messages
// Sends a text-only message. For media, use sendMediaMessage below.
const sendMessage = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  const { content, replyToId } = req.body;
  const parsedReplyToId = replyToId ? parseInt(replyToId, 10) : null;

  if (!content?.trim()) return res.status(400).json({ error: 'Content required' });

  const guard = await checkOutgoingText({
    userId: user.id, text: content, sourceType: 'hangout_chat', sourceRef: groupId,
    isAdmin: user.role === 'admin' || user.role === 'superadmin',
  });
  if (!guard.ok) return res.status(guard.status).json(guard.body);

  try {
    // Auto-join main group if not already a member
    await ensureMainGroupMembership(user.id);
    await ensureLanguageGroupMembership(user.id, user.language);

    // Creator of the hangout (or its parent topic) always has send access.
    const { rows: [ownerRowSend] } = await query(
      `SELECT 1 FROM hangout_groups h
       WHERE h.id = $1
         AND (h.creator_id = $2
              OR EXISTS (
                SELECT 1 FROM hangout_groups p
                WHERE p.id = h.parent_group_id AND p.creator_id = $2
              ))
       LIMIT 1`,
      [groupId, String(user.id)]
    );
    const isHangoutCreatorSend = !!ownerRowSend;
    const isSuperAdminSend = user.role === 'admin' || user.role === 'superadmin';

    if (!isSuperAdminSend && !isHangoutCreatorSend && !(await isMember(groupId, user.id))) {
      const { rows: [grpInfo] } = await query(
        'SELECT parent_group_id FROM hangout_groups WHERE id = $1', [groupId]
      );
      if (isPrimeCoFounderHangout(groupId, grpInfo?.parent_group_id)) {
        const EntitlementAccessService = require('../../../services/entitlementAccessService');
        const qualifies = await EntitlementAccessService.hasQualifyingPrimeEntitlement(user.id);
        if (!qualifies) return res.status(403).json({ error: 'Not a member of this group' });
        await query(
          `INSERT INTO hangout_group_members (group_id, user_id, role)
           SELECT g.id, $2, 'member' FROM hangout_groups g
           WHERE g.id = COALESCE($3::int, $1) OR g.parent_group_id = COALESCE($3::int, $1)
           ON CONFLICT DO NOTHING`,
          [groupId, user.id, grpInfo?.parent_group_id ?? null]
        );
      } else {
        return res.status(403).json({ error: 'Not a member of this group' });
      }
    }

    // Enforce read-only, mute, and slow mode.
    // Topics inherit their parent's read_only / slow_mode settings, so resolve to the parent row.
    const { rows: groupSettingsRows } = await query(
      `SELECT is_read_only, slow_mode_seconds FROM hangout_groups
         WHERE id = COALESCE(
           (SELECT parent_group_id FROM hangout_groups WHERE id = $1 AND parent_group_id IS NOT NULL),
           $1
         )`,
      [groupId]
    );
    const gs = groupSettingsRows[0];
    if (gs) {
      const isModOrOwner = await isOwnerOrMod(groupId, user.id);

      // Read-only: only mods/owner can send
      if (gs.is_read_only && !isModOrOwner) {
        return res.status(403).json({ error: 'This group is read-only' });
      }

      // Ban + mute check
      const { rows: memberRows } = await query(
        'SELECT is_banned, is_muted, muted_until FROM hangout_group_members WHERE group_id=$1 AND user_id=$2',
        [groupId, user.id]
      );
      if (memberRows[0]?.is_banned) {
        return res.status(403).json({ error: 'You are banned from this group' });
      }
      if (memberRows[0]?.is_muted) {
        if (!memberRows[0].muted_until || new Date(memberRows[0].muted_until) > new Date()) {
          return res.status(403).json({ error: 'You are muted in this group' });
        }
        // Mute expired — clear across parent + all sibling topics so the cascade stays consistent
        await query(
          `UPDATE hangout_group_members SET is_muted = false, muted_until = NULL
             WHERE user_id = $2
               AND group_id IN (
                 SELECT id FROM hangout_groups
                  WHERE id = COALESCE((SELECT parent_group_id FROM hangout_groups WHERE id = $1 AND parent_group_id IS NOT NULL), $1)
                     OR parent_group_id = COALESCE((SELECT parent_group_id FROM hangout_groups WHERE id = $1 AND parent_group_id IS NOT NULL), $1)
               )`,
          [groupId, user.id]
        );
      }

      // Slow mode: enforce for non-mods
      if (gs.slow_mode_seconds > 0 && !isModOrOwner) {
        const { rows: lastMsgRows } = await query(
          `SELECT created_at FROM chat_messages WHERE room = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT 1`,
          [`hangout:${groupId}`, user.id]
        );
        if (lastMsgRows.length > 0) {
          const elapsed = (Date.now() - new Date(lastMsgRows[0].created_at).getTime()) / 1000;
          if (elapsed < gs.slow_mode_seconds) {
            return res.status(429).json({ error: `Slow mode: wait ${Math.ceil(gs.slow_mode_seconds - elapsed)}s` });
          }
        }
      }
    }

    // Block check: group creator blocked sender OR sender blocked group creator
    const { rows: groupCreatorRows } = await query(
      'SELECT creator_id FROM hangout_groups WHERE id = $1',
      [groupId]
    );
    const creatorId = groupCreatorRows[0]?.creator_id;
    if (creatorId && String(creatorId) !== String(user.id)) {
      const [blockedByCreator, blockedByUser] = await Promise.all([
        BlockedUser.isBlocked(creatorId, user.id),
        BlockedUser.isBlocked(user.id, creatorId),
      ]);
      if (blockedByCreator || blockedByUser) {
        return res.status(403).json({ error: 'Cannot send message in this group' });
      }
    }

    const room = `hangout:${groupId}`;
    const text = content.trim().slice(0, 2000);

    // Look up fresh photo from DB for storage and response (only use valid web URLs)
    const photoResult = await query('SELECT photo_file_id FROM users WHERE id = $1', [user.id]);
    const rawPhoto = photoResult.rows[0]?.photo_file_id || user.photoUrl || null;
    const photoUrl = isValidPhotoUrl(rawPhoto) ? rawPhoto : null;

    // BUG-I: reply_to_id must reference an existing, non-deleted message in the same room.
    let safeReplyToId = null;
    if (parsedReplyToId) {
      const { rows: parentRows } = await query(
        'SELECT 1 FROM chat_messages WHERE id = $1 AND room = $2 AND is_deleted = false',
        [parsedReplyToId, room]
      );
      if (parentRows.length) safeReplyToId = parsedReplyToId;
    }

    const { rows } = await query(
      `INSERT INTO chat_messages (room, user_id, username, first_name, photo_url, content, reply_to_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, room, user_id, username, first_name, photo_url, content,
                 media_url, media_type, media_mime, media_thumb_url,
                 media_width, media_height, media_metadata, reply_to_id, created_at`,
      [room, user.id, user.username || null, user.firstName || user.first_name || null, photoUrl, text, safeReplyToId]
    );

    const msg = normalizeMessage(rows[0]);

    // Attach reply_to preview if replying (BUG-H: skip soft-deleted parents)
    if (safeReplyToId) {
      const { rows: replyRows } = await query(
        'SELECT first_name, username, content, media_type, message_type, meta, media_thumb_url, media_url FROM chat_messages WHERE id = $1 AND room = $2 AND is_deleted = false',
        [safeReplyToId, room]
      );
      if (replyRows[0]) {
        msg.reply_to = {
          name: replyRows[0].first_name || replyRows[0].username || 'User',
          content: buildReplyPreviewText(replyRows[0]),
          mediaType: replyRows[0].media_type || null,
          mediaThumbUrl: replyRows[0].media_thumb_url || null,
          mediaUrl: replyRows[0].media_url || null,
        };
      }
    }

    // Touch activity timestamp
    await query('UPDATE hangout_groups SET last_activity_at = NOW() WHERE id = $1', [groupId]);

    // Parse @mentions and notify tagged users (non-blocking, same pattern as chatController.js)
    setImmediate(() => {
      mentionService.createChatMentions(msg.id, user.id, text, room).catch(() => {});
    });

    // Broadcast via Socket.IO
    const io = req.app.get('io');
    if (io) {
      io.to(room).emit('chat:message', msg);
    }

    // Slack hangout bridge — notify creator channel of member message (fire-and-forget)
    (async () => {
      try {
        const slackHangoutBridgeService = require('../../../services/slackHangoutBridgeService');
        await slackHangoutBridgeService.notifyHangoutMessage(groupId, msg, user);
      } catch (_) {}
    })();

    // ── Webapp → Telegram bridge: forward text to linked Telegram group ──
    (async () => {
      try {
        const { rows: tgRows } = await query(
          `SELECT COALESCE(p.telegram_chat_id, g.telegram_chat_id) AS tg_chat_id,
                  g.telegram_topic_id
           FROM hangout_groups g
           LEFT JOIN hangout_groups p ON p.id = g.parent_group_id
           WHERE g.id = $1
             AND COALESCE(p.telegram_chat_id, g.telegram_chat_id) IS NOT NULL`,
          [groupId]
        );
        if (tgRows.length === 0) return;
        const tgChatId = tgRows[0].tg_chat_id;
        const tgThreadId = tgRows[0].telegram_topic_id || undefined;
        const { getBotInstance } = require('../../core/bot');
        const bot = getBotInstance();
        if (!bot) return;
        const senderName = user.firstName || user.first_name || user.username || 'User';
        await bot.telegram.sendMessage(tgChatId, `${senderName}: ${text}`, { parse_mode: undefined, message_thread_id: tgThreadId });
      } catch (bridgeErr) {
        logger.warn('[App→TG Bridge] REST text forward failed', { error: bridgeErr.message, groupId });
      }
    })();

    return res.json({ success: true, message: msg });
  } catch (err) {
    logger.error('sendMessage hangout error', err);
    return res.status(500).json({ error: 'Failed to send message' });
  }
};

// POST /api/webapp/hangouts/groups/:id/read
const markAsRead = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });
  try {
    if (!(await isMember(groupId, user.id))) {
      return res.status(403).json({ error: 'Not a member of this group' });
    }
    await query(
      'UPDATE hangout_group_members SET last_read_at = NOW() WHERE group_id = $1 AND user_id = $2',
      [groupId, user.id]
    );
    return res.json({ success: true });
  } catch (err) {
    logger.error('markAsRead error', err);
    return res.status(500).json({ error: 'Failed to mark as read' });
  }
};

// GET /api/webapp/hangouts/groups/discover
const discoverGroups = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  try {
    // Hide hangouts linked to a paid creator channel from non-subscribers.
    // PRIME-linked hangouts (Santino's Cult) require the 'prime' entitlement.
    // Subscription/paid hangouts require an active creator sub with that owner.
    // Admins bypass entirely.
    const isAdmin = user.role === 'admin' || user.role === 'superadmin';
    const primeHangoutIds = [SANTINO_PRIME_HANGOUT_GROUP_ID];
    const accessFilter = isAdmin ? '' : `
         AND (
           -- system hangouts (no creator) always visible
           g.creator_id IS NULL OR g.creator_id = ''
           -- owner always sees own hangout
           OR g.creator_id = $1
           -- PRIME co-founder hangouts → qualifying PRIME only (lifetime OR duration_days >= 30)
           OR (g.id = ANY($2::int[]) AND EXISTS (
             SELECT 1 FROM user_entitlements ue
             LEFT JOIN plans p ON p.id = ue.source_plan_id
             WHERE ue.user_id = $1 AND ue.add_on_id = 'prime'
               AND ue.is_consumed = false
               AND (ue.is_lifetime = true OR (ue.expires_at IS NOT NULL AND ue.expires_at > NOW()))
               AND (
                 ue.source_plan_id IS NULL
                 OR p.is_lifetime = true
                 OR p.duration_days >= 30
               )
           ))
           -- channel-linked: gate on channel access
           OR (g.channel_id IS NOT NULL AND (
             cc.access_type = 'free'
             OR (cc.access_type = 'prime' AND EXISTS (
               SELECT 1 FROM user_entitlements ue
               LEFT JOIN plans p ON p.id = ue.source_plan_id
               WHERE ue.user_id = $1 AND ue.add_on_id = 'prime'
                 AND ue.is_consumed = false
                 AND (ue.is_lifetime = true OR (ue.expires_at IS NOT NULL AND ue.expires_at > NOW()))
                 AND (
                   ue.source_plan_id IS NULL
                   OR p.is_lifetime = true
                   OR p.duration_days >= 30
                 )
             ))
             OR (cc.access_type IN ('subscription','paid') AND EXISTS (
               SELECT 1 FROM creator_subscriptions cs
               WHERE cs.subscriber_id = $1 AND cs.creator_id = g.creator_id
                 AND cs.status = 'active'
                 AND (cs.expires_at IS NULL OR cs.expires_at > NOW())
             ))
           ))
           -- no-channel + public/free → visible to all members
           OR (g.channel_id IS NULL AND g.access_level IN ('public', 'free') AND g.id != ALL($2::int[]))
           -- no-channel + exclusive → ONLY visible to active creator subscribers
           OR (g.channel_id IS NULL AND g.access_level = 'exclusive' AND g.id != ALL($2::int[]) AND EXISTS (
             SELECT 1 FROM creator_subscriptions cs
             WHERE cs.subscriber_id = $1 AND cs.creator_id = g.creator_id
               AND cs.status = 'active'
               AND (cs.expires_at IS NULL OR cs.expires_at > NOW())
           ))
         )`;
    const queryParams = isAdmin ? [user.id] : [user.id, primeHangoutIds];
    const { rows } = await query(
      `SELECT g.id, g.name, g.description, g.avatar_url, g.creator_id,
              g.is_public, g.access_level, g.is_paid, g.price_usd, g.created_at, g.channel_id,
              cc.name as channel_name,
              cc.slug as channel_slug,
              cc.access_type as channel_access_type,
              cc.price_usd as channel_price_usd,
              (CASE WHEN g.channel_id IS NULL THEN 0 ELSE (SELECT COUNT(*)::int FROM channel_videos cv WHERE cv.channel_id = g.channel_id AND cv.status = 'published') END) as channel_video_count,
              (SELECT COUNT(*)::int FROM hangout_group_members m WHERE m.group_id = g.id) as member_count,
              (SELECT jr.status FROM hangout_join_requests jr
               WHERE jr.group_id = g.id AND jr.user_id = $1
               ORDER BY jr.created_at DESC LIMIT 1) as my_request_status
       FROM hangout_groups g
       LEFT JOIN creator_channels cc ON cc.id = g.channel_id
       WHERE g.is_main = false
         AND g.is_wall_of_fame = false
         AND g.parent_group_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM hangout_group_members gm WHERE gm.group_id = g.id AND gm.user_id = $1
         )${accessFilter}
       ORDER BY g.created_at DESC
       LIMIT 50`,
      queryParams
    );

    const groups = rows.map(r => ({
      id: r.id,
      name: r.name,
      description: r.description,
      avatarUrl: r.avatar_url,
      creatorId: r.creator_id,
      isPublic: r.is_public,
      accessLevel: r.access_level || 'public',
      memberCount: r.member_count,
      createdAt: r.created_at,
      myRequestStatus: r.my_request_status || null,
      isPaid: !!r.is_paid,
      priceUsd: Number(r.price_usd) || 0,
      channelId: r.channel_id || null,
      channelName: r.channel_name || null,
      channelSlug: r.channel_slug || null,
      channelAccessType: r.channel_access_type || null,
      channelPriceUsd: r.channel_price_usd ? Number(r.channel_price_usd) : null,
      channelVideoCount: r.channel_video_count ?? 0,
      // Tells the frontend to use direct join (not request) even if is_public=false
      isPrimeHangout: isPrimeCoFounderHangout(r.id, r.parent_group_id),
    }));

    return res.json({ success: true, groups });
  } catch (err) {
    logger.error('discoverGroups error', err);
    return res.status(500).json({ error: 'Failed to discover groups' });
  }
};

// POST /api/webapp/hangouts/groups/:id/request-join
const requestJoinGroup = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  // Rate limit: max 10 join requests per user per hour
  try {
    const redis = getRedis();
    const rlKey = `hangout:join-request:rl:${user.id}`;
    const count = await redis.incr(rlKey);
    if (count === 1) await redis.expire(rlKey, 3600);
    if (count > 10) return res.status(429).json({ error: 'Too many join requests. Try again later.' });
  } catch (_rlErr) {
    // non-fatal — proceed if Redis is temporarily unavailable
  }

  try {
    const { rows: groupRows } = await query('SELECT * FROM hangout_groups WHERE id=$1', [groupId]);
    if (groupRows.length === 0) return res.status(404).json({ error: 'Group not found' });
    const group = groupRows[0];

    if (group.is_public) return res.status(400).json({ error: 'This group is public, use join instead' });
    if (group.parent_group_id) return res.status(400).json({ error: 'Request to join the parent hangout instead' });

    // Banned users must not be able to re-enter through the request queue
    // (isMember() treats banned rows as "not a member", so check explicitly).
    const { rows: banRows } = await query(
      'SELECT 1 FROM hangout_group_members WHERE group_id = $1 AND user_id = $2 AND is_banned = true',
      [groupId, user.id]
    );
    if (banRows.length > 0) return res.status(403).json({ error: 'You are banned from this group' });

    if (await isMember(groupId, user.id)) return res.status(409).json({ error: 'Already a member' });

    // Block check: creator blocked requester OR requester blocked creator
    if (group.creator_id && String(group.creator_id) !== String(user.id)) {
      const [blockedByCreator, blockedByUser] = await Promise.all([
        BlockedUser.isBlocked(group.creator_id, user.id),
        BlockedUser.isBlocked(user.id, group.creator_id),
      ]);
      if (blockedByCreator || blockedByUser) {
        return res.status(403).json({ error: 'Cannot request to join this group' });
      }
    }

    // Upsert: a previously rejected request OR a stale accepted one (user was
    // accepted, then left or was kicked) goes back to pending. Before this,
    // anyone who had ever been accepted got "Request already pending" forever.
    const { rows } = await query(
      `INSERT INTO hangout_join_requests (group_id, user_id, status)
       VALUES ($1, $2, 'pending')
       ON CONFLICT (group_id, user_id) DO UPDATE
         SET status = 'pending', created_at = NOW(), resolved_at = NULL, resolved_by = NULL
         WHERE hangout_join_requests.status IN ('rejected', 'accepted')
       RETURNING *`,
      [groupId, user.id]
    );

    if (rows.length === 0) {
      return res.status(409).json({ error: 'Request already pending', code: 'REQUEST_PENDING' });
    }

    // Notify the creator AND every owner/admin/moderator — they can all review now.
    const requesterName = user.firstName || user.first_name || user.username || 'Someone';
    const reviewerIds = (await getJoinRequestReviewerIds(group)).filter((id) => id !== String(user.id));
    reviewerIds.forEach((reviewerId) => {
      NotificationEmitter.emit({
        type: 'group_join_request', category: 'hangouts', priority: 'normal',
        actorId: user.id, targetUserId: reviewerId,
        entityType: 'group', entityId: String(groupId),
        message: `${requesterName} requested to join ${group.name}`,
        metadata: { groupName: group.name },
      });
    });
    // Live badge update for reviewers who have the app open
    emitToUsers(reviewerIds, 'hangout:join-request:new', {
      groupId,
      groupName: group.name,
      request: {
        id: rows[0].id,
        user_id: String(user.id),
        username: user.username || null,
        first_name: user.firstName || user.first_name || null,
        created_at: rows[0].created_at,
      },
    });

    return res.json({ success: true, request: rows[0] });
  } catch (err) {
    logger.error('requestJoinGroup error', err);
    return res.status(500).json({ error: 'Failed to submit join request' });
  }
};

// GET /api/webapp/hangouts/groups/:id/requests
const getJoinRequests = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    // Creator, owners/admins/moderators and platform admins can view requests
    // (same set that handleJoinRequest accepts — previously only the creator
    // could SEE the queue while owners could act on it blind).
    const { rows: groupRows } = await query('SELECT id, creator_id FROM hangout_groups WHERE id=$1', [groupId]);
    if (groupRows.length === 0) return res.status(404).json({ error: 'Group not found' });
    if (!(await canManageJoinRequests(groupRows[0], user))) {
      return res.status(403).json({ error: 'Only the group creator or staff can view requests' });
    }

    const { rows } = await query(
      `SELECT jr.id, jr.user_id, jr.status, jr.created_at,
              u.username, u.first_name, u.photo_file_id as photo_url
       FROM hangout_join_requests jr
       JOIN users u ON u.id = jr.user_id
       WHERE jr.group_id = $1 AND jr.status = 'pending'
       ORDER BY jr.created_at ASC`,
      [groupId]
    );

    return res.json({
      success: true,
      requests: rows.map(r => ({
        ...r,
        photo_url: isValidPhotoUrl(r.photo_url) ? r.photo_url : null,
      })),
    });
  } catch (err) {
    logger.error('getJoinRequests error', err);
    return res.status(500).json({ error: 'Failed to load requests' });
  }
};

// POST /api/webapp/hangouts/groups/:id/requests/:requestId/:action
const handleJoinRequest = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  const requestId = parseInt(req.params.requestId);
  const action = req.params.action;

  if (!Number.isFinite(groupId) || !Number.isFinite(requestId)) {
    return res.status(400).json({ error: 'Invalid ID' });
  }
  if (action !== 'accept' && action !== 'reject') {
    return res.status(400).json({ error: 'Action must be accept or reject' });
  }

  try {
    // Creator, group owners (role='owner'), and platform admins/superadmins can manage requests
    const { rows: groupRows } = await query('SELECT * FROM hangout_groups WHERE id=$1', [groupId]);
    if (groupRows.length === 0) return res.status(404).json({ error: 'Group not found' });

    if (!(await canManageJoinRequests(groupRows[0], user))) {
      return res.status(403).json({ error: 'Only the group creator or staff can manage requests' });
    }

    // Wrap the accept path in a transaction so UPDATE request + INSERT member are atomic
    const client = await getClient();
    let joinRequest;
    let newStatus;
    try {
      await client.query('BEGIN');

      newStatus = action === 'accept' ? 'accepted' : 'rejected';
      const { rows } = await client.query(
        `UPDATE hangout_join_requests
         SET status = $1, resolved_at = NOW(), resolved_by = $2
         WHERE id = $3 AND group_id = $4 AND status = 'pending'
         RETURNING *`,
        [newStatus, user.id, requestId, groupId]
      );

      if (rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Request not found or already handled' });
      }

      joinRequest = rows[0];

      // On accept, re-check block status in case a block was placed after the request
      if (action === 'accept') {
        if (joinRequest.user_id && String(joinRequest.user_id) !== String(user.id)) {
          const [blockedByCreator, blockedByRequester] = await Promise.all([
            BlockedUser.isBlocked(user.id, joinRequest.user_id),
            BlockedUser.isBlocked(joinRequest.user_id, user.id),
          ]);
          if (blockedByCreator || blockedByRequester) {
            // Silently reject: revert the accept we just wrote
            await client.query(
              `UPDATE hangout_join_requests
               SET status = 'rejected', resolved_at = NOW(), resolved_by = $1
               WHERE id = $2`,
              [user.id, requestId]
            );
            await client.query('COMMIT');
            return res.status(403).json({ error: 'Cannot accept this request' });
          }
        }

        // PRIME gate: if this is a co-founder PRIME hangout, the requester must
        // still hold a qualifying PRIME entitlement at accept time (they may have
        // lost it since they submitted the request).
        if (isPrimeCoFounderHangout(groupId, groupRows[0].parent_group_id)) {
          const EntitlementAccessService = require('../../../services/entitlementAccessService');
          const qualifies = await EntitlementAccessService.hasQualifyingPrimeEntitlement(joinRequest.user_id);
          if (!qualifies) {
            await client.query('ROLLBACK');
            return res.status(402).json({ error: 'User no longer has qualifying PRIME membership' });
          }
        }

        // Requester may have been banned after submitting — never let accept un-ban.
        const { rows: bannedRows } = await client.query(
          'SELECT 1 FROM hangout_group_members WHERE group_id = $1 AND user_id = $2 AND is_banned = true',
          [groupId, joinRequest.user_id]
        );
        if (bannedRows.length > 0) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: 'This user is banned from the group' });
        }

        // Check if user is already a member (ON CONFLICT DO NOTHING returns rowCount=0 for both
        // capacity-exceeded AND already-member cases — distinguish them here so we don't falsely
        // reject a valid approval when the user was already added via another path).
        const { rows: alreadyMemberRows } = await client.query(
          `SELECT 1 FROM hangout_group_members WHERE group_id = $1 AND user_id = $2`,
          [groupId, joinRequest.user_id]
        );
        if (alreadyMemberRows.length === 0) {
          // Not yet a member — check capacity then insert
          const { rowCount } = await client.query(
            `INSERT INTO hangout_group_members (group_id, user_id, role)
             SELECT $1, $2, 'member'
             WHERE (SELECT COUNT(*) FROM hangout_group_members WHERE group_id = $1 AND (is_banned = false OR is_banned IS NULL)) < (
               SELECT max_members FROM hangout_groups WHERE id = $1
             )
             ON CONFLICT DO NOTHING`,
            [groupId, joinRequest.user_id]
          );
          if (rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Group is full' });
          }
        }
        // Auto-join all topics (child groups) — mirrors joinGroup so accepted users
        // can join topic socket rooms (the socket handler does a direct membership check,
        // not the COALESCE parent-group check that isMember() uses).
        await client.query(
          `INSERT INTO hangout_group_members (group_id, user_id, role)
           SELECT id, $1, 'member'
           FROM hangout_groups
           WHERE parent_group_id = $2
           ON CONFLICT (group_id, user_id) DO NOTHING`,
          [String(joinRequest.user_id), groupId]
        );
        // If already a member, accept is a no-op (idempotent) — commit the status update
      }

      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    if (action === 'accept') {
      // Push a real-time socket event so the accepted user's group list refreshes
      // without requiring a manual page reload. Mirrors the hangout:invite:received flow.
      try {
        const io = socketSingleton.get ? socketSingleton.get() : socketSingleton;
        if (io && joinRequest.user_id) {
          io.to(`user:${joinRequest.user_id}`).emit('hangout:joined', {
            groupId,
            groupName: groupRows[0].name,
          });
        }
      } catch (_) { /* non-fatal */ }

      // Notify the requester (fire-and-forget after transaction committed)
      NotificationEmitter.emit({
        type: 'group_request_accepted', category: 'hangouts', priority: 'normal',
        actorId: user.id, targetUserId: joinRequest.user_id,
        entityType: 'group', entityId: String(groupId),
        message: `Your request to join ${groupRows[0].name} was accepted`,
        metadata: { groupName: groupRows[0].name },
      });

      // Touch activity + tell the room a new member arrived (member list refresh)
      query('UPDATE hangout_groups SET last_activity_at = NOW() WHERE id = $1', [groupId]).catch(() => {});
      emitToHangoutGroup(groupId, 'hangout:member:joined', { groupId, userId: String(joinRequest.user_id) });
    } else {
      // Let the requester's Discover list drop the "Pending" state immediately
      emitToUsers([String(joinRequest.user_id)], 'hangout:join-request:rejected', {
        groupId,
        groupName: groupRows[0].name,
      });
    }

    // Keep every reviewer's pending badge in sync (another mod may have just
    // handled the request they were looking at).
    getJoinRequestReviewerIds(groupRows[0]).then((ids) => {
      emitToUsers(ids, 'hangout:join-request:resolved', { groupId, requestId, status: newStatus });
    }).catch(() => {});

    return res.json({ success: true, status: newStatus });
  } catch (err) {
    logger.error('handleJoinRequest error', err);
    return res.status(500).json({ error: 'Failed to handle request' });
  }
};

// Helper: write a moderation audit record — never throws, never blocks the caller
async function auditModeration(groupId, actorId, targetId, action, reason = null, metadata = null) {
  try {
    await query(
      `INSERT INTO hangout_moderation_audit (group_id, actor_id, target_id, action, reason, metadata)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [groupId, String(actorId), targetId != null ? String(targetId) : null, action, reason, metadata ? JSON.stringify(metadata) : null]
    );
  } catch (err) {
    logger.warn('auditModeration failed', { groupId, action, err: err.message });
  }
}

// Helper: check if user is owner or moderator (banned moderators are excluded).
// Topics (child groups) inherit staff roles from their parent: every member is
// auto-joined to topics with role='member', so without the parent lookup a
// group owner could not moderate (end calls, kick, pin…) inside a topic.
const isOwnerOrMod = async (groupId, userId) => {
  const { rows } = await query(
    `SELECT 1 FROM hangout_group_members
     WHERE user_id = $2
       AND is_banned = FALSE
       AND role IN ('owner','admin','moderator')
       AND group_id IN (
         SELECT $1::int
         UNION
         SELECT parent_group_id FROM hangout_groups WHERE id = $1 AND parent_group_id IS NOT NULL
       )
     LIMIT 1`,
    [groupId, userId]
  );
  return rows.length > 0;
};

// Helper: who may review join requests for a private group?
// Creator, staff roles (owner/admin/moderator) and platform admins.
const canManageJoinRequests = async (group, user) => {
  if (!group) return false;
  if (String(group.creator_id) === String(user.id)) return true;
  const platformRole = String(user.role || '').toLowerCase();
  if (platformRole === 'admin' || platformRole === 'superadmin') return true;
  return isOwnerOrMod(group.id, user.id);
};

// Helper: user ids of everyone who should hear about a join request
// (creator + non-banned owner/admin/moderator members), deduplicated.
const getJoinRequestReviewerIds = async (group) => {
  const ids = new Set();
  if (group.creator_id) ids.add(String(group.creator_id));
  try {
    const { rows } = await query(
      `SELECT user_id FROM hangout_group_members
       WHERE group_id = $1 AND is_banned = FALSE AND role IN ('owner','admin','moderator')`,
      [group.id]
    );
    rows.forEach((r) => ids.add(String(r.user_id)));
  } catch (err) {
    logger.warn('getJoinRequestReviewerIds failed', { groupId: group.id, error: err.message });
  }
  return [...ids];
};

// Helper: push a real-time event to a set of users' personal socket rooms.
const emitToUsers = (userIds, event, data) => {
  try {
    const io = socketSingleton.get ? socketSingleton.get() : socketSingleton;
    if (!io || typeof io.to !== 'function') return;
    userIds.forEach((uid) => io.to(`user:${uid}`).emit(event, data));
  } catch (_) { /* non-fatal */ }
};

// POST /api/webapp/hangouts/groups/:id/ban
const banMember = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  const { userId: targetId } = req.body;
  if (!Number.isFinite(groupId) || !targetId) return res.status(400).json({ error: 'Missing fields' });

  try {
    const { rows: callerRows } = await query(
      "SELECT role FROM hangout_group_members WHERE group_id=$1 AND user_id=$2 AND is_banned = FALSE",
      [groupId, user.id]
    );
    const callerRole = callerRows[0]?.role;
    const isSuperAdmin = user.role === 'admin' || user.role === 'superadmin';
    if (!callerRole && !isSuperAdmin) return res.status(403).json({ error: 'Not authorized' });
    if (!['owner','admin','moderator'].includes(callerRole) && !isSuperAdmin) return res.status(403).json({ error: 'Not authorized' });

    const { rows: targetRows } = await query(
      'SELECT role FROM hangout_group_members WHERE group_id=$1 AND user_id=$2',
      [groupId, targetId]
    );
    if (targetRows.length === 0) return res.status(404).json({ error: 'User not in group' });
    const targetRole = targetRows[0].role;
    if (targetRole === 'owner') return res.status(403).json({ error: 'Cannot ban the owner' });
    // Privilege escalation guard: moderator cannot ban admin; only owner/superadmin can ban admin
    if (targetRole === 'admin' && callerRole !== 'owner' && !isSuperAdmin) {
      return res.status(403).json({ error: 'Only the group owner can ban an admin' });
    }

    await query(
      `UPDATE hangout_group_members SET is_banned = true
       WHERE user_id = $1
         AND group_id IN (
           SELECT id FROM hangout_groups WHERE id = $2 OR parent_group_id = $2
         )`,
      [targetId, groupId]
    );
    auditModeration(groupId, user.id, targetId, 'ban', req.body.reason || null, null);
    matrixService.removeFromHangoutRoom(groupId, { id: targetId, matrix_user_id: null }).catch(() => {});
    return res.json({ success: true });
  } catch (err) {
    logger.error('banMember error', err);
    return res.status(500).json({ error: 'Failed to ban member' });
  }
};

// POST /api/webapp/hangouts/groups/:id/unban
const unbanMember = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  const { userId: targetId } = req.body;
  if (!Number.isFinite(groupId) || !targetId) return res.status(400).json({ error: 'Missing fields' });

  try {
    if (!(await isOwnerOrMod(groupId, user.id))) return res.status(403).json({ error: 'Not authorized' });
    await query(
      `UPDATE hangout_group_members SET is_banned = false
         WHERE user_id = $1
           AND group_id IN (
             SELECT id FROM hangout_groups WHERE id = $2 OR parent_group_id = $2
           )`,
      [targetId, groupId]
    );
    auditModeration(groupId, user.id, targetId, 'unban', null, null);
    return res.json({ success: true });
  } catch (err) {
    logger.error('unbanMember error', err);
    return res.status(500).json({ error: 'Failed to unban member' });
  }
};

// POST /api/webapp/hangouts/groups/:id/mute
const muteMember = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  const { userId: targetId } = req.body;
  if (!Number.isFinite(groupId) || !targetId) return res.status(400).json({ error: 'Missing fields' });

  // Clamp durationMinutes: 1 min minimum, 10080 min (7 days) maximum, default 60
  const rawDuration = req.body.durationMinutes;
  const durationMinutes = Number.isFinite(Number(rawDuration)) ? Math.min(Math.max(1, Number(rawDuration)), 10080) : 60;

  try {
    if (!(await isOwnerOrMod(groupId, user.id))) return res.status(403).json({ error: 'Not authorized' });
    const { rows: targetRows } = await query(
      'SELECT role FROM hangout_group_members WHERE group_id=$1 AND user_id=$2',
      [groupId, targetId]
    );
    if (targetRows.length === 0) return res.status(404).json({ error: 'User not in group' });
    if (targetRows[0].role === 'owner') return res.status(403).json({ error: 'Cannot mute the owner' });

    const mutedUntil = new Date(Date.now() + durationMinutes * 60000);
    await query(
      `UPDATE hangout_group_members SET is_muted = true, muted_until = $3
         WHERE user_id = $2
           AND group_id IN (
             SELECT id FROM hangout_groups WHERE id = $1 OR parent_group_id = $1
           )`,
      [groupId, targetId, mutedUntil]
    );
    auditModeration(groupId, user.id, targetId, 'mute', req.body.reason || null, { durationSeconds: Math.min(durationMinutes, 10080) * 60 });
    return res.json({ success: true, mutedUntil });
  } catch (err) {
    logger.error('muteMember error', err);
    return res.status(500).json({ error: 'Failed to mute member' });
  }
};

// POST /api/webapp/hangouts/groups/:id/unmute
const unmuteMember = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  const { userId: targetId } = req.body;
  if (!Number.isFinite(groupId) || !targetId) return res.status(400).json({ error: 'Missing fields' });

  try {
    if (!(await isOwnerOrMod(groupId, user.id))) return res.status(403).json({ error: 'Not authorized' });
    await query(
      `UPDATE hangout_group_members SET is_muted = false, muted_until = NULL
         WHERE user_id = $2
           AND group_id IN (
             SELECT id FROM hangout_groups WHERE id = $1 OR parent_group_id = $1
           )`,
      [groupId, targetId]
    );
    auditModeration(groupId, user.id, targetId, 'unmute', null, null);
    return res.json({ success: true });
  } catch (err) {
    logger.error('unmuteMember error', err);
    return res.status(500).json({ error: 'Failed to unmute member' });
  }
};

// POST /api/webapp/hangouts/groups/:id/promote
const promoteMember = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  const { userId: targetId, toRole = 'moderator' } = req.body;
  if (!Number.isFinite(groupId) || !targetId) return res.status(400).json({ error: 'Missing fields' });
  if (!['admin', 'moderator'].includes(toRole)) return res.status(400).json({ error: 'Invalid role' });

  try {
    const { rows: callerRows } = await query(
      `SELECT role FROM hangout_group_members WHERE group_id=$1 AND user_id=$2`,
      [groupId, user.id]
    );
    if (!callerRows.length) return res.status(403).json({ error: 'Not a member' });
    const callerRole = callerRows[0].role;

    // Only owner can promote to admin. Owner or admin can promote to moderator.
    // System-admins may manage other members but cannot self-promote to group admin.
    const isSysAdmin = user.role === 'admin' || user.role === 'superadmin';
    if (toRole === 'admin' && callerRole !== 'owner' && !(isSysAdmin && String(targetId) !== String(user.id))) {
      return res.status(403).json({ error: 'Only the owner can promote to admin' });
    }
    if (toRole === 'moderator' && callerRole !== 'owner' && callerRole !== 'admin' && user.role !== 'admin' && user.role !== 'superadmin') {
      return res.status(403).json({ error: 'Only owner or admin can promote to moderator' });
    }

    // Cannot promote owner or someone already at/above the target role
    const { rows: targetRows } = await query(
      `SELECT role FROM hangout_group_members WHERE group_id=$1 AND user_id=$2`,
      [groupId, targetId]
    );
    if (!targetRows.length) return res.status(404).json({ error: 'Target not a member' });
    const targetRole = targetRows[0].role;
    if (targetRole === 'owner') return res.status(400).json({ error: 'Cannot change owner role' });
    if (targetRole === toRole) return res.status(400).json({ error: `Already a ${toRole}` });

    const { rowCount } = await query(
      `UPDATE hangout_group_members SET role=$1 WHERE group_id=$2 AND user_id=$3`,
      [toRole, groupId, targetId]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'Member not found' });

    auditModeration(groupId, user.id, targetId, `promote_to_${toRole}`, null, { previousRole: targetRole });

    const level = toRole === 'admin' ? 75 : 50;
    const matrixUserId = `@pnptv_${targetId}:${process.env.MATRIX_SERVER_NAME || 'matrix.pnptv.app'}`;
    matrixService.setUserPowerLevel(groupId, matrixUserId, level).catch(() => {});

    return res.json({ success: true });
  } catch (err) {
    logger.error('promoteMember error', err);
    return res.status(500).json({ error: 'Failed to promote member' });
  }
};

// POST /api/webapp/hangouts/groups/:id/demote
const demoteMember = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  const { userId: targetId, toRole = 'member' } = req.body;
  if (!Number.isFinite(groupId) || !targetId) return res.status(400).json({ error: 'Missing fields' });
  if (!['moderator', 'member'].includes(toRole)) return res.status(400).json({ error: 'Invalid role' });

  try {
    const { rows: callerRows } = await query(
      `SELECT role FROM hangout_group_members WHERE group_id=$1 AND user_id=$2`,
      [groupId, user.id]
    );
    if (!callerRows.length) return res.status(403).json({ error: 'Not a member' });
    const callerRole = callerRows[0].role;

    if (callerRole !== 'owner' && callerRole !== 'admin' && user.role !== 'admin' && user.role !== 'superadmin') {
      return res.status(403).json({ error: 'Only owner or admin can demote members' });
    }

    const { rows: targetRows } = await query(
      `SELECT role FROM hangout_group_members WHERE group_id=$1 AND user_id=$2`,
      [groupId, targetId]
    );
    if (!targetRows.length) return res.status(404).json({ error: 'Target not a member' });
    const targetRole = targetRows[0].role;

    if (targetRole === 'owner') return res.status(400).json({ error: 'Cannot demote owner' });
    // Admin can only demote moderators; only owner can demote admins
    if (targetRole === 'admin' && callerRole !== 'owner' && user.role !== 'admin' && user.role !== 'superadmin') {
      return res.status(403).json({ error: 'Only the owner can demote admins' });
    }
    if (targetRole === toRole) return res.status(400).json({ error: `Already a ${toRole}` });

    await query(
      `UPDATE hangout_group_members SET role=$1 WHERE group_id=$2 AND user_id=$3`,
      [toRole, groupId, targetId]
    );

    auditModeration(groupId, user.id, targetId, `demote_to_${toRole}`, null, { previousRole: targetRole });

    const level = toRole === 'moderator' ? 50 : 0;
    const matrixUserId = `@pnptv_${targetId}:${process.env.MATRIX_SERVER_NAME || 'matrix.pnptv.app'}`;
    matrixService.setUserPowerLevel(groupId, matrixUserId, level).catch(() => {});

    return res.json({ success: true });
  } catch (err) {
    logger.error('demoteMember error', err);
    return res.status(500).json({ error: 'Failed to demote member' });
  }
};

// GET /api/webapp/hangouts/groups/:id/moderation/audit
const getModerationAudit = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    if (!(await isOwnerOrMod(groupId, user.id))) return res.status(403).json({ error: 'Not authorized' });

    const before = req.query.before ? new Date(req.query.before) : null;
    const { rows } = await query(
      `SELECT id, group_id, actor_id, target_id, action, reason, metadata, created_at
       FROM hangout_moderation_audit
       WHERE group_id = $1
         AND ($2::timestamptz IS NULL OR created_at < $2)
       ORDER BY created_at DESC
       LIMIT 100`,
      [groupId, before]
    );
    return res.json({ entries: rows });
  } catch (err) {
    logger.error('getModerationAudit error', err);
    return res.status(500).json({ error: 'Failed to fetch audit log' });
  }
};

// POST /api/webapp/hangouts/groups/:id/pin
const pinMessage = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  const { eventId, body } = req.body;
  if (!Number.isFinite(groupId) || !eventId) return res.status(400).json({ error: 'Missing fields' });

  try {
    if (!(await isOwnerOrMod(groupId, user.id))) return res.status(403).json({ error: 'Not authorized' });

    const { rows } = await query(
      `INSERT INTO hangout_pinned_messages (group_id, matrix_event_id, message_body, pinned_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (group_id, matrix_event_id) DO NOTHING
       RETURNING *`,
      [groupId, eventId, (body || '').slice(0, 500), user.id]
    );
    return res.json({ success: true, pin: rows[0] || null });
  } catch (err) {
    logger.error('pinMessage error', err);
    return res.status(500).json({ error: 'Failed to pin message' });
  }
};

// DELETE /api/webapp/hangouts/groups/:id/pin/:eventId
const unpinMessage = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  const { eventId } = req.params;
  if (!Number.isFinite(groupId) || !eventId) return res.status(400).json({ error: 'Missing fields' });

  try {
    if (!(await isOwnerOrMod(groupId, user.id))) return res.status(403).json({ error: 'Not authorized' });
    await query('DELETE FROM hangout_pinned_messages WHERE group_id=$1 AND matrix_event_id=$2', [groupId, eventId]);
    return res.json({ success: true });
  } catch (err) {
    logger.error('unpinMessage error', err);
    return res.status(500).json({ error: 'Failed to unpin message' });
  }
};

// GET /api/webapp/hangouts/groups/:id/pins
const getPinnedMessages = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    if (!(await isMember(groupId, user.id))) return res.status(403).json({ error: 'Not a member' });
    const { rows } = await query(
      `SELECT p.*, u.first_name AS pinned_by_name
       FROM hangout_pinned_messages p
       LEFT JOIN users u ON u.id = p.pinned_by
       WHERE p.group_id = $1
       ORDER BY p.pinned_at DESC
       LIMIT 20`,
      [groupId]
    );
    return res.json({ success: true, pins: rows });
  } catch (err) {
    logger.error('getPinnedMessages error', err);
    return res.status(500).json({ error: 'Failed to load pins' });
  }
};

// PUT /api/webapp/hangouts/groups/:id/settings
const updateGroupSettings = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    if (!(await isOwnerOrMod(groupId, user.id))) return res.status(403).json({ error: 'Not authorized' });

    const { slowModeSeconds, isReadOnly, allowMedia, allowMemberInvites, autoDeleteHours, tags, isPublic, accessLevel, name, description, feedVisibility, rules } = req.body;

    // Only owners can change visibility, access level, and name — moderators cannot
    if (isPublic !== undefined || accessLevel !== undefined || name !== undefined) {
      const { rows: ownerRows } = await query(
        `SELECT 1 FROM hangout_group_members WHERE group_id=$1 AND user_id=$2 AND role='owner'`,
        [groupId, user.id]
      );
      if (ownerRows.length === 0) return res.status(403).json({ error: 'Only the group owner can change visibility and name' });
    }

    const sets = [];
    const vals = [];
    let idx = 1;

    if (slowModeSeconds !== undefined) { sets.push(`slow_mode_seconds = $${idx++}`); vals.push(Math.max(0, Math.min(slowModeSeconds, 3600))); }
    if (isReadOnly !== undefined) { sets.push(`is_read_only = $${idx++}`); vals.push(!!isReadOnly); }
    if (allowMedia !== undefined) { sets.push(`allow_media = $${idx++}`); vals.push(!!allowMedia); }
    if (allowMemberInvites !== undefined) { sets.push(`allow_member_invites = $${idx++}`); vals.push(!!allowMemberInvites); }
    if (autoDeleteHours !== undefined) { sets.push(`auto_delete_hours = $${idx++}`); vals.push(Math.max(0, Math.min(autoDeleteHours, 8760))); }
    if (tags !== undefined && Array.isArray(tags)) { sets.push(`tags = $${idx++}`); vals.push(tags.slice(0, 5).map(t => String(t).slice(0, 30))); }
    if (isPublic !== undefined) { sets.push(`is_public = $${idx++}`); vals.push(!!isPublic); }
    if (accessLevel !== undefined && ['public', 'free', 'exclusive'].includes(accessLevel)) {
      sets.push(`access_level = $${idx++}`); vals.push(accessLevel);
      // Keep is_public in sync: public → true, free/exclusive → false
      sets.push(`is_public = $${idx++}`); vals.push(accessLevel === 'public');
    }
    if (name !== undefined && name.trim()) { sets.push(`name = $${idx++}`); vals.push(name.trim().slice(0, 100)); }
    if (description !== undefined) { sets.push(`description = $${idx++}`); vals.push((description || '').trim().slice(0, 500)); }
    if (feedVisibility !== undefined && ['public', 'shadow', 'ghost'].includes(feedVisibility)) { sets.push(`feed_visibility = $${idx++}`); vals.push(feedVisibility); }
    if (rules !== undefined) { sets.push(`rules = $${idx++}`); vals.push(rules ? String(rules).trim().slice(0, 1000) || null : null); }

    if (sets.length === 0) return res.status(400).json({ error: 'No settings to update' });

    vals.push(groupId);
    const { rows } = await query(
      `UPDATE hangout_groups SET ${sets.join(', ')} WHERE id = $${idx} AND is_main = false
       RETURNING id, name, description, is_public, access_level, slow_mode_seconds, is_read_only, allow_media, allow_member_invites, auto_delete_hours, tags, feed_visibility, rules`,
      vals
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Group not found or is main' });

    // Sync relevant settings to Matrix room (non-blocking)
    matrixService.syncRoomSettings(groupId, {
      isReadOnly: isReadOnly !== undefined ? !!isReadOnly : undefined,
      allowMedia: allowMedia !== undefined ? !!allowMedia : undefined,
      allowMemberInvites: allowMemberInvites !== undefined ? !!allowMemberInvites : undefined,
      name: name !== undefined ? name.trim().slice(0, 100) : undefined,
      description: description !== undefined ? (description || '').trim().slice(0, 500) : undefined,
    }).catch(err => logger.warn('syncRoomSettings failed (non-critical):', err.message));

    // Invalidate tg-hangout-full cache for any linked Telegram group so rules propagate immediately
    if (rules !== undefined || name !== undefined) {
      try {
        const { getRedis } = require('../../../config/redis');
        const redis = getRedis();
        const { rows: tgRows } = await query('SELECT telegram_chat_id FROM hangout_groups WHERE id = $1', [groupId]);
        if (tgRows[0]?.telegram_chat_id) {
          await redis.del(`tg-hangout-full:${tgRows[0].telegram_chat_id}`);
        }
      } catch (_e) { /* non-critical */ }
    }

    return res.json({ success: true, settings: rows[0] });
  } catch (err) {
    logger.error('updateGroupSettings error', err);
    return res.status(500).json({ error: 'Failed to update settings' });
  }
};

// POST /api/webapp/hangouts/groups/:id/transfer
const transferOwnership = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  const { userId: newOwnerId } = req.body;
  if (!Number.isFinite(groupId) || !newOwnerId) return res.status(400).json({ error: 'Missing fields' });

  try {
    // Only current owner
    const { rows: groupRows } = await query('SELECT creator_id, is_main FROM hangout_groups WHERE id=$1', [groupId]);
    if (groupRows.length === 0) return res.status(404).json({ error: 'Group not found' });
    if (groupRows[0].is_main) return res.status(400).json({ error: 'Cannot transfer main group' });
    if (String(groupRows[0].creator_id) !== String(user.id)) return res.status(403).json({ error: 'Only the owner can transfer' });

    // Verify target is a member
    if (!(await isMember(groupId, newOwnerId))) return res.status(404).json({ error: 'Target user is not a member' });

    // Cannot transfer ownership to a banned member
    const { rows: banCheckRows } = await query(
      `SELECT is_banned FROM hangout_group_members WHERE group_id=$1 AND user_id=$2`,
      [groupId, newOwnerId]
    );
    if (banCheckRows[0]?.is_banned) {
      return res.status(400).json({ error: 'Cannot transfer ownership to a banned member' });
    }

    // Transfer — all three mutations must be atomic
    const txClient = await getClient();
    try {
      await txClient.query('BEGIN');
      await txClient.query('UPDATE hangout_groups SET creator_id = $1 WHERE id = $2', [newOwnerId, groupId]);
      await txClient.query("UPDATE hangout_group_members SET role = 'member' WHERE group_id=$1 AND user_id=$2", [groupId, user.id]);
      await txClient.query("UPDATE hangout_group_members SET role = 'owner' WHERE group_id=$1 AND user_id=$2", [groupId, newOwnerId]);
      await txClient.query('COMMIT');
    } catch (txErr) {
      await txClient.query('ROLLBACK');
      throw txErr;
    } finally {
      txClient.release();
    }

    return res.json({ success: true });
  } catch (err) {
    logger.error('transferOwnership error', err);
    return res.status(500).json({ error: 'Failed to transfer ownership' });
  }
};

// GET /api/webapp/hangouts/groups/:id/invite-link
const getInviteLink = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    const isOwnerMod = await isOwnerOrMod(groupId, user.id);

    if (!isOwnerMod) {
      const { rows: gs } = await query('SELECT is_public, allow_member_invites FROM hangout_groups WHERE id=$1', [groupId]);
      if (!gs[0]) return res.status(404).json({ error: 'Group not found' });
      // Private groups: only owners/moderators may generate the link
      if (!gs[0].is_public) {
        return res.status(403).json({ error: 'Only owners and moderators can generate invite links for private groups' });
      }
      if (!gs[0].allow_member_invites) return res.status(403).json({ error: 'Not authorized' });
      if (!(await isMember(groupId, user.id))) return res.status(403).json({ error: 'Not a member' });
    }

    // Get or generate invite code
    let { rows } = await query('SELECT invite_code FROM hangout_groups WHERE id=$1', [groupId]);
    if (!rows[0]?.invite_code) {
      const code = require('crypto').randomBytes(6).toString('hex');
      const result = await query(
        'UPDATE hangout_groups SET invite_code = $1 WHERE id = $2 RETURNING invite_code',
        [code, groupId]
      );
      rows = result.rows;
    }
    return res.json({ success: true, inviteCode: rows[0].invite_code, inviteUrl: `https://pnptv.app/hangouts/invite/${rows[0].invite_code}` });
  } catch (err) {
    logger.error('getInviteLink error', err);
    return res.status(500).json({ error: 'Failed to generate invite link' });
  }
};

// DELETE /api/webapp/hangouts/groups/:id/invite-link
const revokeInviteLink = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    const { rows: groupRows } = await query('SELECT creator_id FROM hangout_groups WHERE id=$1', [groupId]);
    if (groupRows.length === 0) return res.status(404).json({ error: 'Group not found' });

    const isOwnerUser = String(groupRows[0].creator_id) === String(user.id);
    const isAdminUser = user.role === 'admin' || user.role === 'superadmin';
    if (!isOwnerUser && !isAdminUser) {
      return res.status(403).json({ error: 'Only the group owner can revoke the invite link' });
    }

    await query('UPDATE hangout_groups SET invite_code = NULL WHERE id = $1', [groupId]);
    return res.json({ success: true });
  } catch (err) {
    logger.error('revokeInviteLink error', err);
    return res.status(500).json({ error: 'Failed to revoke invite link' });
  }
};

// POST /api/webapp/hangouts/groups/join-by-invite/:code
const joinByInvite = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const { code } = req.params;
  if (!code) return res.status(400).json({ error: 'Missing invite code' });

  // Rate limit: max 20 invite join attempts per user per hour
  try {
    const redis = getRedis();
    const rlKey = `hangout:join-invite:rl:${user.id}`;
    const count = await redis.incr(rlKey);
    if (count === 1) await redis.expire(rlKey, 3600);
    if (count > 20) return res.status(429).json({ error: 'Too many join attempts. Try again later.' });
  } catch (_rlErr) {
    // non-fatal — proceed if Redis is temporarily unavailable
  }

  try {
    const { rows: groupRows } = await query('SELECT * FROM hangout_groups WHERE invite_code = $1', [code]);
    if (groupRows.length === 0) return res.status(404).json({ error: 'Invalid invite link' });
    const group = groupRows[0];

    // Block check
    if (group.creator_id && String(group.creator_id) !== String(user.id)) {
      const [b1, b2] = await Promise.all([
        BlockedUser.isBlocked(group.creator_id, user.id),
        BlockedUser.isBlocked(user.id, group.creator_id),
      ]);
      if (b1 || b2) return res.status(403).json({ error: 'Cannot join this group' });
    }

    // Ban check
    const { rows: memberCheck } = await query(
      'SELECT is_banned FROM hangout_group_members WHERE group_id=$1 AND user_id=$2',
      [group.id, user.id]
    );
    if (memberCheck.length > 0 && memberCheck[0].is_banned) return res.status(403).json({ error: 'You are banned from this group' });
    if (memberCheck.length > 0) return res.json({ success: true, groupId: group.id }); // already member

    // Paid/channel access gate — invite links do NOT bypass payment walls
    const isOwnerByCreator = String(group.creator_id) === String(user.id);
    if (!isOwnerByCreator) {
      if (group.channel_id) {
        const EntitlementAccessService = require('../../../services/entitlementAccessService');
        const hasAccess = await EntitlementAccessService.hasResourceAccess(String(user.id), 'channel', String(group.channel_id));
        if (!hasAccess.allowed) {
          return res.status(402).json({ error: 'This hangout requires channel access', channelId: group.channel_id });
        }
      }
      if (group.is_paid && Number(group.price_usd) > 0) {
        const EntitlementAccessService = require('../../../services/entitlementAccessService');
        const hasAccess = await EntitlementAccessService.hasResourceAccess(String(user.id), 'hangout', String(group.id));
        if (!hasAccess.allowed) {
          return res.status(402).json({ error: 'This hangout requires purchase', priceUsd: group.price_usd, groupId: group.id });
        }
      }

      // PRIME co-founder hangout gate — invite links do NOT bypass the PRIME requirement
      if (isPrimeCoFounderHangout(group.id, group.parent_group_id)) {
        const EntitlementAccessService = require('../../../services/entitlementAccessService');
        const qualifies = await EntitlementAccessService.hasQualifyingPrimeEntitlement(user.id);
        if (!qualifies) {
          return res.status(402).json({ error: 'Requires qualifying PRIME membership' });
        }
      }
    }

    // Capacity check + insert (transactional to prevent race-condition overshoot)
    const txClient = await getClient();
    try {
      await txClient.query('BEGIN');
      const { rows: lockedGroup } = await txClient.query(
        'SELECT id, max_members FROM hangout_groups WHERE id = $1 FOR UPDATE',
        [group.id]
      );
      if (!lockedGroup[0]) {
        await txClient.query('ROLLBACK');
        return res.status(404).json({ error: 'Group not found' });
      }
      const { rows: [{ count }] } = await txClient.query(
        'SELECT COUNT(*)::int AS count FROM hangout_group_members WHERE group_id = $1',
        [group.id]
      );
      const { rows: alreadyMember2 } = await txClient.query(
        'SELECT 1 FROM hangout_group_members WHERE group_id=$1 AND user_id=$2',
        [group.id, user.id]
      );
      if (alreadyMember2.length === 0 && count >= lockedGroup[0].max_members) {
        await txClient.query('ROLLBACK');
        return res.status(409).json({ error: 'Group is full' });
      }
      const { rowCount } = await txClient.query(
        `INSERT INTO hangout_group_members (group_id, user_id, role)
         VALUES ($1, $2, 'member') ON CONFLICT (group_id, user_id) DO NOTHING`,
        [group.id, user.id]
      );
      // Auto-join all topics (child groups) of this group
      await txClient.query(
        `INSERT INTO hangout_group_members (group_id, user_id, role)
         SELECT id, $1, 'member'
         FROM hangout_groups
         WHERE parent_group_id = $2
         ON CONFLICT (group_id, user_id) DO NOTHING`,
        [String(user.id), group.id]
      );
      await txClient.query('COMMIT');
      if (rowCount === 0 && alreadyMember2.length === 0) {
        // ON CONFLICT DO NOTHING fired but we verified not already a member — group full race
        return res.status(409).json({ error: 'Group is full' });
      }
    } catch (txErr) {
      await txClient.query('ROLLBACK').catch(() => {});
      throw txErr;
    } finally {
      txClient.release();
    }

    matrixService.inviteToHangoutRoom(group.id, {
      id: user.id, telegram: user.telegram || String(user.id),
      username: user.username || null, first_name: user.firstName || user.first_name || null,
      matrix_user_id: null, matrix_access_token: null, matrix_device_id: null,
    }).catch(() => {});

    return res.json({ success: true, groupId: group.id });
  } catch (err) {
    logger.error('joinByInvite error', err);
    return res.status(500).json({ error: 'Failed to join group' });
  }
};

// PUT /api/webapp/hangouts/groups/:id/notification
const updateNotificationMode = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id);
  const { mode } = req.body;
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });
  const validModes = ['all', 'mentions', 'muted'];
  if (!validModes.includes(mode)) return res.status(400).json({ error: 'Invalid mode. Use: all, mentions, muted' });

  try {
    if (!(await isMember(groupId, user.id))) return res.status(403).json({ error: 'Not a member' });
    await query(
      'UPDATE hangout_group_members SET notification_mode = $3 WHERE group_id=$1 AND user_id=$2',
      [groupId, user.id, mode]
    );
    return res.json({ success: true });
  } catch (err) {
    logger.error('updateNotificationMode error', err);
    return res.status(500).json({ error: 'Failed to update notification mode' });
  }
};

// POST /api/webapp/hangouts/groups/:id/messages/:msgId/admin-delete
// (also still mounted at the legacy POST /:id/delete-message route for backward compat)
const adminDeleteMessage = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  try {
    const groupId = parseInt(req.params.id, 10);
    const msgId = parseInt(req.params.msgId ?? req.body?.msgId, 10);
    if (!Number.isFinite(groupId) || !Number.isFinite(msgId)) return res.status(400).json({ error: 'Invalid IDs' });

    if (!(await isOwnerOrMod(groupId, user.id))) return res.status(403).json({ error: 'Moderator access required' });

    const { rowCount } = await query(
      `UPDATE chat_messages SET is_deleted = true, deleted_at = NOW(), deleted_by = $3
       WHERE id = $1 AND room = $2`,
      [msgId, `hangout:${groupId}`, user.id]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'Message not found' });

    auditModeration(groupId, user.id, null, 'admin_delete_message', null, { messageId: msgId });

    // Emit deletion to room members
    emitToHangoutGroup(groupId, 'hangout:message:deleted', { messageId: msgId, groupId, deletedBy: user.id });
    return res.json({ success: true });
  } catch (err) {
    logger.error('adminDeleteMessage error', err);
    return res.status(500).json({ error: 'Failed to delete message' });
  }
};

// ── Helper: aggregated reactions for a message, annotated with reacted_by_me ──
const fetchReactions = async (messageId, currentUserId) => {
  const { rows } = await query(
    `SELECT emoji, COUNT(*)::int AS count, array_agg(user_id) AS users
     FROM chat_message_reactions
     WHERE message_id = $1
     GROUP BY emoji`,
    [messageId]
  );
  const uid = String(currentUserId);
  return rows.map((r) => ({
    emoji: r.emoji,
    count: r.count,
    users: Array.isArray(r.users) ? r.users.map(String) : [],
    reacted_by_me: Array.isArray(r.users) && r.users.map(String).includes(uid),
  }));
};

// PATCH /api/webapp/hangouts/groups/:id/messages/:msgId
const editMessage = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  const msgId   = parseInt(req.params.msgId, 10);
  if (!Number.isFinite(groupId) || !Number.isFinite(msgId)) {
    return res.status(400).json({ error: 'Invalid parameters' });
  }

  const content = req.body.content?.trim();
  if (!content) return res.status(400).json({ error: 'Content required' });
  if (content.length > 2000) return res.status(400).json({ error: 'Content too long' });

  try {
    if (!(await isMember(groupId, user.id))) {
      return res.status(403).json({ error: 'Not a member of this group' });
    }

    const { rows: msgRows } = await query(
      `SELECT id, user_id, created_at, is_deleted FROM chat_messages WHERE id=$1 AND room='hangout:'||$2`,
      [msgId, groupId]
    );
    if (msgRows.length === 0) return res.status(404).json({ error: 'Message not found' });

    const msg = msgRows[0];
    if (String(msg.user_id) !== String(user.id)) {
      return res.status(403).json({ error: 'Cannot edit another user\'s message' });
    }
    if (msg.is_deleted) return res.status(409).json({ error: 'Cannot edit a deleted message' });

    const ageMs = Date.now() - new Date(msg.created_at).getTime();
    if (ageMs > 48 * 60 * 60 * 1000) {
      return res.status(409).json({ error: 'Message too old to edit (48-hour limit)' });
    }

    const { rows: updated } = await query(
      `UPDATE chat_messages
       SET content = $1,
           edited_at = NOW(),
           edit_count = edit_count + 1,
           original_content = COALESCE(original_content, content)
       WHERE id = $2
       RETURNING id, content, edited_at, edit_count`,
      [content, msgId]
    );

    const result = updated[0];
    const io = socketSingleton.get ? socketSingleton.get() : socketSingleton;
    if (io) {
      io.to(`hangout:${groupId}`).emit('hangout:message:edited', {
        messageId: result.id,
        content:   result.content,
        editedAt:  result.edited_at,
        editCount: result.edit_count,
      });
    }

    return res.json({ success: true, message: result });
  } catch (err) {
    logger.error('editMessage error', err);
    return res.status(500).json({ error: 'Failed to edit message' });
  }
};

// DELETE /api/webapp/hangouts/groups/:id/messages/:msgId
const deleteMessage = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  const msgId   = parseInt(req.params.msgId, 10);
  if (!Number.isFinite(groupId) || !Number.isFinite(msgId)) {
    return res.status(400).json({ error: 'Invalid parameters' });
  }

  // Accept forAll from both query-string and body
  const isAdminUser = user.role === 'admin' || user.role === 'superadmin';
  const forAllParam = (req.query.forAll ?? req.body?.forAll) === 'true';
  // Admins always delete for everyone
  const forAll = isAdminUser ? true : forAllParam;

  try {
    if (!isAdminUser && !(await isMember(groupId, user.id))) {
      return res.status(403).json({ error: 'Not a member of this group' });
    }

    const { rows: msgRows } = await query(
      `SELECT id, user_id, is_deleted FROM chat_messages WHERE id=$1 AND room='hangout:'||$2`,
      [msgId, groupId]
    );
    if (msgRows.length === 0) return res.status(404).json({ error: 'Message not found' });

    const msg = msgRows[0];
    if (msg.is_deleted) return res.status(409).json({ error: 'Message already deleted' });

    const isOwnMessage = String(msg.user_id) === String(user.id);

    if (!isAdminUser) {
      if (forAll && !isOwnMessage) {
        // Only mods/owner may delete others' messages for everyone
        if (!(await isOwnerOrMod(groupId, user.id))) {
          return res.status(403).json({ error: 'Not authorized to delete this message for all' });
        }
      } else if (!forAll && !isOwnMessage) {
        return res.status(403).json({ error: 'Cannot delete another user\'s message' });
      }
    }

    await query(
      `UPDATE chat_messages
       SET is_deleted = true, deleted_by = $1, deleted_for_all = $2
       WHERE id = $3`,
      [String(user.id), forAll, msgId]
    );

    if (forAll && !isOwnMessage) {
      auditModeration(groupId, user.id, msg.user_id, 'delete_message', null, { messageId: msgId });
    }

    const io = socketSingleton.get ? socketSingleton.get() : socketSingleton;
    if (io) {
      io.to(`hangout:${groupId}`).emit('hangout:message:deleted', {
        messageId: msgId,
        deletedBy: user.id,
        forAll,
      });
    }

    return res.json({ success: true });
  } catch (err) {
    logger.error('deleteMessage error', err);
    return res.status(500).json({ error: 'Failed to delete message' });
  }
};

// GET /api/webapp/hangouts/groups/:id/messages/search?q=
const searchMessages = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  if (!Number.isFinite(groupId)) return res.status(400).json({ error: 'Invalid group id' });

  const q = req.query.q?.trim();
  if (!q || q.length < 2) return res.status(400).json({ error: 'Query must be at least 2 characters' });

  try {
    if (!(await isMember(groupId, user.id))) {
      return res.status(403).json({ error: 'Not a member of this group' });
    }

    const room = `hangout:${groupId}`;
    const { rows } = await query(
      `SELECT cm.id, cm.room, cm.user_id, cm.username, cm.first_name,
              COALESCE(u.photo_file_id, cm.photo_url) AS photo_url,
              cm.content,
              cm.media_url, cm.media_type, cm.media_mime,
              cm.media_thumb_url, cm.media_width, cm.media_height,
              cm.media_metadata, cm.reply_to_id,
              r.first_name AS reply_name, r.username AS reply_username, r.content AS reply_content,
              r.media_type AS reply_media_type, r.message_type AS reply_message_type, r.meta AS reply_meta,
              r.media_thumb_url AS reply_media_thumb_url, r.media_url AS reply_media_url,
              cm.created_at, cm.edited_at, cm.edit_count, cm.is_pinned
       FROM chat_messages cm
       LEFT JOIN users u ON u.id = cm.user_id
       LEFT JOIN chat_messages r ON r.id = cm.reply_to_id AND r.room = cm.room AND r.is_deleted = false
       WHERE cm.room = $1
         AND cm.is_deleted = false
         AND to_tsvector('english', COALESCE(cm.content, '')) @@ plainto_tsquery('english', $2)
       ORDER BY cm.created_at DESC
       LIMIT 30`,
      [room, q]
    );

    for (const msg of rows) {
      if (msg.reply_to_id && (msg.reply_name || msg.reply_username)) {
        msg.reply_to = {
          name: msg.reply_name || msg.reply_username || 'User',
          content: buildReplyPreviewText({
            content: msg.reply_content,
            media_type: msg.reply_media_type,
            message_type: msg.reply_message_type,
            meta: msg.reply_meta,
          }),
          mediaType: msg.reply_media_type || null,
          mediaThumbUrl: msg.reply_media_thumb_url || null,
          mediaUrl: msg.reply_media_url || null,
        };
      }
      delete msg.reply_name; delete msg.reply_username; delete msg.reply_content;
      delete msg.reply_media_type; delete msg.reply_message_type; delete msg.reply_meta;
      delete msg.reply_media_thumb_url; delete msg.reply_media_url;
      msg.reactions = [];
    }

    return res.json({ success: true, messages: rows.map(normalizeMessage) });
  } catch (err) {
    logger.error('searchMessages error', err);
    return res.status(500).json({ error: 'Failed to search messages' });
  }
};

// POST /api/webapp/hangouts/groups/:id/messages/:msgId/react
const toggleReaction = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  const msgId   = parseInt(req.params.msgId, 10);
  if (!Number.isFinite(groupId) || !Number.isFinite(msgId)) {
    return res.status(400).json({ error: 'Invalid parameters' });
  }

  const emoji = req.body.emoji?.trim();
  const { isAllowedReaction } = require('../../../services/reactionService');
  if (!isAllowedReaction(emoji)) return res.status(400).json({ error: 'Emoji not allowed', code: 'EMOJI_NOT_ALLOWED' });

  try {
    if (!(await isMember(groupId, user.id))) {
      return res.status(403).json({ error: 'Not a member of this group' });
    }

    // Verify message belongs to this group
    const { rows: msgRows } = await query(
      `SELECT id FROM chat_messages WHERE id=$1 AND room='hangout:'||$2 AND is_deleted=false`,
      [msgId, groupId]
    );
    if (msgRows.length === 0) return res.status(404).json({ error: 'Message not found' });

    // Check if reaction already exists
    const { rows: existing } = await query(
      `SELECT id FROM chat_message_reactions WHERE message_id=$1 AND user_id=$2 AND emoji=$3`,
      [msgId, String(user.id), emoji]
    );

    if (existing.length > 0) {
      // Remove the reaction
      await query(
        `DELETE FROM chat_message_reactions WHERE message_id=$1 AND user_id=$2 AND emoji=$3`,
        [msgId, String(user.id), emoji]
      );
    } else {
      // Enforce max 20 unique emojis per message
      const { rows: uniqueEmojiRows } = await query(
        `SELECT COUNT(DISTINCT emoji)::int AS cnt FROM chat_message_reactions WHERE message_id=$1`,
        [msgId]
      );
      if (uniqueEmojiRows[0].cnt >= 20) {
        return res.status(409).json({ error: 'Maximum of 20 unique emoji reactions reached for this message' });
      }
      await query(
        `INSERT INTO chat_message_reactions (message_id, user_id, emoji) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [msgId, String(user.id), emoji]
      );
    }

    const reactions = await fetchReactions(msgId, user.id);

    // reacted_by_me is per-viewer — strip it from the broadcast so each client
    // derives their own from users[]. The HTTP response keeps it for the actor.
    const io = socketSingleton.get ? socketSingleton.get() : socketSingleton;
    if (io) {
      const broadcastReactions = reactions.map(({ reacted_by_me, ...rest }) => rest);
      io.to(`hangout:${groupId}`).emit('hangout:reaction:updated', {
        messageId: msgId,
        reactions: broadcastReactions,
      });
    }

    return res.json({ success: true, reactions });
  } catch (err) {
    logger.error('toggleReaction error', err);
    return res.status(500).json({ error: 'Failed to toggle reaction' });
  }
};

// GET /api/webapp/hangouts/groups/:id/messages/:msgId/reactions
const getReactions = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  const msgId   = parseInt(req.params.msgId, 10);
  if (!Number.isFinite(groupId) || !Number.isFinite(msgId)) {
    return res.status(400).json({ error: 'Invalid parameters' });
  }

  try {
    if (!(await isMember(groupId, user.id))) {
      return res.status(403).json({ error: 'Not a member of this group' });
    }

    // Verify message belongs to this group
    const { rows: msgRows } = await query(
      `SELECT id FROM chat_messages WHERE id=$1 AND room='hangout:'||$2 AND is_deleted=false`,
      [msgId, groupId]
    );
    if (msgRows.length === 0) return res.status(404).json({ error: 'Message not found' });

    const reactions = await fetchReactions(msgId, user.id);
    return res.json({ success: true, reactions });
  } catch (err) {
    logger.error('getReactions error', err);
    return res.status(500).json({ error: 'Failed to load reactions' });
  }
};

// ── Per-user hangout thread state: pin / mute / read-message ────────────────
// All use PUT with schema columns on hangout_group_members:
//   is_pinned, is_user_muted, last_read_message_id
// (is_archived/archived_at remain on the table but are unused.)

// PUT /api/webapp/hangouts/groups/:id/pin  body: { pinned: boolean }
const pinGroup = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  if (!Number.isFinite(groupId)) return res.status(400).json({ error: 'Invalid group id' });
  const pinned = req.body?.pinned === true;

  try {
    const { rowCount } = await query(
      `UPDATE hangout_group_members
          SET is_pinned = $3
        WHERE group_id = $1 AND user_id = $2`,
      [groupId, user.id, pinned]
    );
    if (rowCount === 0) return res.status(403).json({ error: 'Not a member of this group' });
    return res.json({ success: true, pinned });
  } catch (err) {
    logger.error('pinGroup error', err);
    return res.status(500).json({ error: 'Operation failed' });
  }
};

// PUT /api/webapp/hangouts/groups/:id/mute  body: { until: ISOString | "forever" | null }
const muteGroupForUser = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  if (!Number.isFinite(groupId)) return res.status(400).json({ error: 'Invalid group id' });
  const until = req.body?.until;

  let mutedUntil = null;
  let isMuted = false;
  if (until === 'forever') {
    isMuted = true;
    mutedUntil = null; // muted indefinitely
  } else if (typeof until === 'string' && until.length > 0) {
    const d = new Date(until);
    if (isNaN(d.getTime())) return res.status(400).json({ error: 'Invalid until timestamp' });
    isMuted = d > new Date();
    mutedUntil = d.toISOString();
  } else if (until === null) {
    isMuted = false;
    mutedUntil = null;
  } else {
    return res.status(400).json({ error: 'until must be ISO string, "forever", or null' });
  }

  try {
    const { rowCount } = await query(
      `UPDATE hangout_group_members
          SET is_user_muted  = $3,
              user_mute_until = $4
        WHERE group_id = $1 AND user_id = $2`,
      [groupId, user.id, isMuted, mutedUntil]
    );
    if (rowCount === 0) return res.status(403).json({ error: 'Not a member of this group' });
    return res.json({ success: true, mutedUntil });
  } catch (err) {
    logger.error('muteGroupForUser error', err);
    return res.status(500).json({ error: 'Operation failed' });
  }
};

// PUT /api/webapp/hangouts/groups/:id/read-message  body: { messageId: number }
const markMessageRead = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  const messageId = parseInt(req.body?.messageId, 10);
  if (!Number.isFinite(groupId) || !Number.isFinite(messageId) || messageId <= 0) {
    return res.status(400).json({ error: 'Invalid group id or messageId' });
  }

  try {
    // Only advance the pointer forward — never rewind
    const { rowCount } = await query(
      `UPDATE hangout_group_members
          SET last_read_message_id = $3,
              last_read_at         = NOW()
        WHERE group_id = $1 AND user_id = $2
          AND (last_read_message_id IS NULL OR last_read_message_id < $3)`,
      [groupId, user.id, messageId]
    );
    return res.json({ success: true, lastReadMessageId: messageId, updated: rowCount > 0 });
  } catch (err) {
    logger.error('markMessageRead error', err);
    return res.status(500).json({ error: 'Operation failed' });
  }
};

// ── Forward a hangout chat message to DMs and/or other hangouts ──────────────
// POST /api/webapp/hangouts/messages/:messageId/forward
// Body: { targets: Array<{type:'dm', userId}|{type:'hangout', groupId}>, note?: string }
// Response: { success, results: [{ target, status:'sent'|'skipped', messageId?, reason? }] }
const forwardMessage = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const messageId = parseInt(req.params.messageId, 10);
  if (!Number.isFinite(messageId) || messageId <= 0) {
    return res.status(400).json({ error: 'Invalid messageId' });
  }

  const rawTargets = Array.isArray(req.body?.targets) ? req.body.targets : [];
  if (rawTargets.length === 0) return res.status(400).json({ error: 'targets required' });
  if (rawTargets.length > 10) return res.status(400).json({ error: 'Max 10 targets per forward' });
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : '';

  // Normalize + dedupe targets
  const seen = new Set();
  const targets = [];
  for (const t of rawTargets) {
    if (!t || typeof t !== 'object') continue;
    if (t.type === 'dm' && t.userId) {
      const key = `dm:${t.userId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ type: 'dm', userId: String(t.userId) });
    } else if (t.type === 'hangout' && Number.isFinite(parseInt(t.groupId, 10))) {
      const gid = parseInt(t.groupId, 10);
      const key = `hg:${gid}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ type: 'hangout', groupId: gid });
    }
  }
  if (targets.length === 0) return res.status(400).json({ error: 'No valid targets' });

  // Fetch source message — must be in a hangout room and sender must belong there.
  // JOIN users for author photo so forward cards can render the original avatar.
  const { rows: srcRows } = await query(
    `SELECT cm.id, cm.room, cm.user_id, cm.username, cm.first_name, cm.content,
            cm.media_url, cm.media_type, cm.media_mime, cm.media_thumb_url,
            cm.message_type, cm.meta, cm.is_deleted, cm.created_at,
            u.photo_file_id AS author_photo
       FROM chat_messages cm
       LEFT JOIN users u ON u.id = cm.user_id
      WHERE cm.id = $1 LIMIT 1`,
    [messageId]
  );
  const src = srcRows[0];
  if (!src || src.is_deleted) return res.status(404).json({ error: 'Message not found' });
  if (!src.room || !src.room.startsWith('hangout:')) {
    return res.status(400).json({ error: 'Not a hangout message' });
  }
  const srcGroupId = parseInt(src.room.split(':')[1], 10);
  // Sender must be a member of the source hangout to forward from it
  const { rows: srcMemberRows } = await query(
    `SELECT 1 FROM hangout_group_members WHERE group_id=$1 AND user_id=$2 AND COALESCE(is_banned,false)=false`,
    [srcGroupId, user.id]
  );
  if (srcMemberRows.length === 0) {
    return res.status(403).json({ error: 'Not a member of the source hangout' });
  }

  // Sender profile for hangout destination inserts
  const { rows: senderRows } = await query(
    `SELECT photo_file_id, username, first_name FROM users WHERE id = $1`,
    [user.id]
  );
  const senderPhoto = senderRows[0]?.photo_file_id && isValidPhotoUrl(senderRows[0].photo_file_id)
    ? senderRows[0].photo_file_id : null;
  const senderUsername = senderRows[0]?.username || user.username || null;
  const senderFirstName = senderRows[0]?.first_name || user.firstName || user.first_name || null;

  // Build forwarded content (prepend note if provided)
  const baseContent = src.content || '';
  const content = note ? (baseContent ? `${note}\n\n${baseContent}` : note) : baseContent;
  // Shared-post forwards keep their existing post_card shape (snapshot.note
  // carries the new caption). Every other forward becomes a post_card with
  // meta.kind='forward' so recipients see author + media preview, not a bare
  // text/media row. Legacy columns stay populated for clients that ignore meta.
  let messageType;
  let meta;
  if (src.message_type === 'post_card') {
    messageType = 'post_card';
    meta = {
      ...(src.meta || {}),
      snapshot: {
        ...((src.meta && src.meta.snapshot) || {}),
        note: note || src.meta?.snapshot?.note || null,
      },
    };
  } else {
    messageType = 'post_card';
    meta = {
      kind: 'forward',
      source: {
        type: 'hangout',
        messageId: src.id,
        groupId: srcGroupId,
        authorId: String(src.user_id),
        authorUsername: src.username || null,
        authorFirstName: src.first_name || null,
        authorPhoto: src.author_photo || null,
        createdAt: src.created_at ? new Date(src.created_at).toISOString() : null,
        text: src.content || null,
        mediaUrl: src.media_url || null,
        mediaType: src.media_type || null,
        mediaThumbUrl: src.media_thumb_url || null,
      },
      note: note || null,
    };
  }

  const io = req.app.get('io');
  const DmService = require('../../../services/dmService');
  const { resolveUserId } = require('../../utils/helpers');
  const results = [];

  for (const target of targets) {
    try {
      if (target.type === 'dm') {
        const resolvedRid = (await resolveUserId(target.userId)) || target.userId;
        if (String(resolvedRid) === String(user.id)) {
          results.push({ target, status: 'skipped', reason: 'self' });
          continue;
        }
        // For post_card sources, promote the snapshot's media into DM columns
        // so the media preview renders via the existing DM renderer even if the
        // recipient's client doesn't yet understand post_card meta. For
        // forward cards we zero the media columns — meta.source carries media
        // and duplicating via legacy columns would render the thumbnail twice.
        const isForwardCard = meta && meta.kind === 'forward';
        const srcSnap = (src.meta && src.meta.snapshot) || null;
        const dmMediaUrl = isForwardCard
          ? null
          : src.media_url || (src.message_type === 'post_card' ? (srcSnap?.mediaUrl || null) : null);
        const dmMediaType = isForwardCard
          ? null
          : src.media_type || (src.message_type === 'post_card' ? (srcSnap?.mediaType || null) : null);
        const msg = await DmService.sendMessage(
          user.id,
          resolvedRid,
          {
            content: content || null,
            mediaUrl: dmMediaUrl,
            mediaType: dmMediaType,
            mediaMime: isForwardCard ? null : (src.media_mime || null),
            mediaThumbUrl: isForwardCard ? null : (src.media_thumb_url || null),
            messageType,
            meta,
          },
          {}
        );
        if (io) {
          try { io.to(`user:${resolvedRid}`).emit('dm:message', { id: msg.id }); } catch (_) {}
        }
        results.push({ target, status: 'sent', messageId: msg.id });
      } else {
        // hangout target
        const gid = target.groupId;
        const { rows: memberRows } = await query(
          `SELECT is_banned, is_muted, muted_until FROM hangout_group_members
            WHERE group_id=$1 AND user_id=$2`,
          [gid, user.id]
        );
        if (memberRows.length === 0) { results.push({ target, status: 'skipped', reason: 'not_a_member' }); continue; }
        if (memberRows[0].is_banned) { results.push({ target, status: 'skipped', reason: 'banned' }); continue; }
        if (memberRows[0].is_muted && (!memberRows[0].muted_until || new Date(memberRows[0].muted_until) > new Date())) {
          results.push({ target, status: 'skipped', reason: 'muted' }); continue;
        }
        const { rows: gsRows } = await query(
          `SELECT hg.is_read_only,
                  (EXISTS(SELECT 1 FROM hangout_group_members m
                           WHERE m.group_id = hg.id AND m.user_id = $2
                             AND m.role IN ('owner','admin','moderator'))) AS is_mod_or_owner
             FROM hangout_groups hg WHERE hg.id = $1`,
          [gid, user.id]
        );
        if (gsRows[0]?.is_read_only && !gsRows[0].is_mod_or_owner) {
          results.push({ target, status: 'skipped', reason: 'read_only' }); continue;
        }

        const room = `hangout:${gid}`;
        // Forward cards carry media via meta.source — zero legacy columns to
        // avoid the recipient rendering the thumbnail twice.
        const isForwardCard = meta && meta.kind === 'forward';
        const { rows: insRows } = await query(
          `INSERT INTO chat_messages
             (room, user_id, username, first_name, photo_url, content,
              media_url, media_type, media_mime, media_thumb_url, message_type, meta)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)
           RETURNING id, room, user_id, username, first_name, photo_url, content,
                     media_url, media_type, media_mime, media_thumb_url,
                     message_type, meta, created_at`,
          [
            room, user.id, senderUsername, senderFirstName, senderPhoto,
            content || null,
            isForwardCard ? null : (src.media_url || null),
            isForwardCard ? null : (src.media_type || null),
            isForwardCard ? null : (src.media_mime || null),
            isForwardCard ? null : (src.media_thumb_url || null),
            messageType, meta ? JSON.stringify(meta) : null,
          ]
        );
        const newMsg = insRows[0];
        await query('UPDATE hangout_groups SET last_activity_at = NOW() WHERE id = $1', [gid]);
        if (io) io.to(room).emit('chat:message', newMsg);
        results.push({ target, status: 'sent', messageId: newMsg.id });
      }
    } catch (err) {
      logger.warn('forwardMessage per-target failed', { target, error: err.message });
      results.push({ target, status: 'skipped', reason: 'server_error' });
    }
  }

  return res.json({ success: true, results });
};

// ── Notify online hangout members (push) ──────────────────────────────────────

async function notifyOnlineMembers(req, res) {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  const { type } = req.body || {};
  if (!['call_started', 'mainstage'].includes(type)) {
    return res.status(400).json({ error: 'type must be call_started or mainstage' });
  }

  try {
    // Must be owner or mod
    const { rows: memberRows } = await query(
      `SELECT role FROM hangout_group_members WHERE group_id=$1 AND user_id=$2`,
      [groupId, user.id],
    );
    const role = memberRows[0]?.role;
    const isAdmin = user.role === 'admin' || user.role === 'superadmin';
    if (!isAdmin && !['owner', 'moderator'].includes(role)) {
      return res.status(403).json({ error: 'Not authorized' });
    }

    // Redis-based rate limit: 1 notify per hangout per 5 minutes (survives restarts)
    const redis = getRedis();
    const rlKey = `hangout:notify:rl:${groupId}`;
    const isLimited = await redis.set(rlKey, '1', 'NX', 'EX', 300);
    if (!isLimited) return res.status(429).json({ error: 'Please wait before notifying again' });

    // Get group name + all member IDs
    const [groupRes, membersRes] = await Promise.all([
      query(`SELECT name FROM hangout_groups WHERE id=$1`, [groupId]),
      query(`SELECT user_id FROM hangout_group_members WHERE group_id=$1 AND is_banned=false AND user_id != $2`, [groupId, user.id]),
    ]);
    const groupName = groupRes.rows[0]?.name || 'Hangout';
    const allMemberIds = membersRes.rows.map(r => r.user_id);
    if (allMemberIds.length === 0) return res.json({ success: true, sent: 0 });

    // Filter to online members via Redis
    const onlineIds = [];
    const BATCH = 20;
    for (let i = 0; i < allMemberIds.length; i += BATCH) {
      const batch = allMemberIds.slice(i, i + BATCH);
      const pipeline = redis.pipeline();
      batch.forEach(uid => pipeline.exists(`presence:online:${uid}`));
      const results = await pipeline.exec();
      results.forEach(([err, exists], idx) => {
        if (!err && exists) onlineIds.push(batch[idx]);
      });
    }

    if (onlineIds.length === 0) return res.json({ success: true, sent: 0 });

    // Build notification
    const PushNotificationService = require('../../../services/pushNotificationService');
    const notifUrl = `/hangouts?group=${groupId}`;
    let title, body;
    if (type === 'call_started') {
      title = `📞 Call started in ${groupName}`;
      body  = 'A video call just started — join now!';
    } else {
      title = `🎭 Main Stage active in ${groupName}`;
      body  = 'Someone just joined the Main Stage. Come watch!';
    }

    const sent = await PushNotificationService.sendToUsers(onlineIds, { title, body, url: notifUrl, tag: `hangout-activity-${groupId}-${Date.now()}` }, { notifType: 'hangouts' });

    logger.info('notifyOnlineMembers', { groupId, type, online: onlineIds.length, sent });
    return res.json({ success: true, sent });
  } catch (err) {
    logger.error('notifyOnlineMembers error', { error: err.message });
    return res.status(500).json({ error: 'Failed to send notifications' });
  }
}

// POST /api/webapp/hangouts/groups/:id/topics
async function createTopic(req, res) {
  const user = authGuard(req, res); if (!user) return;
  const parentId = parseInt(req.params.id, 10);
  if (!Number.isFinite(parentId) || parentId <= 0) return res.status(400).json({ error: 'Invalid group ID' });
  const { name, description = '' } = req.body;

  if (!name || !name.trim()) return res.status(400).json({ error: 'Topic name required' });

  const sanitizedName = name.trim().replace(/<[^>]*>/g, '').slice(0, 100);
  const sanitizedDesc = String(description || '').trim().replace(/<[^>]*>/g, '').slice(0, 500);

  // Fix MED-01: content moderation on topic name/description
  try {
    const { assertCleanText } = require('../../../services/contentModerationFilter');
    assertCleanText(sanitizedName, 'name');
    assertCleanText(sanitizedDesc, 'description');
  } catch (err) {
    if (err.code === 'FORBIDDEN_CONTENT') {
      return res.status(400).json({ error: err.message, code: err.code, field: err.field, categories: err.categories });
    }
    throw err;
  }

  try {
    // Only owner/admin of the parent group can create topics
    const { rows: memberRows } = await query(
      `SELECT role FROM hangout_group_members WHERE group_id = $1 AND user_id = $2`,
      [parentId, String(user.id)]
    );
    if (!memberRows.length) return res.status(403).json({ error: 'Not a member' });
    const role = memberRows[0].role;
    if (role !== 'owner' && role !== 'admin' && user.role !== 'admin' && user.role !== 'superadmin') {
      return res.status(403).json({ error: 'Only the group owner can create topics' });
    }

    // Ensure the parent group actually exists and is a top-level group
    const { rows: parentRows } = await query(
      `SELECT id FROM hangout_groups WHERE id = $1 AND parent_group_id IS NULL`,
      [parentId]
    );
    if (!parentRows.length) return res.status(404).json({ error: 'Parent group not found or is itself a topic' });

    // Fix HIGH-02+03: wrap in a transaction; compute position atomically via subquery
    const txClient = await getClient();
    let topic;
    try {
      await txClient.query('BEGIN');

      // Enforce max 20 topics inside the transaction (FOR UPDATE is illegal with aggregates; transaction isolation is sufficient)
      const { rows: countRows } = await txClient.query(
        'SELECT COUNT(*)::int AS cnt FROM hangout_groups WHERE parent_group_id = $1',
        [parentId]
      );
      if (countRows[0].cnt >= 20) {
        await txClient.query('ROLLBACK');
        txClient.release();
        return res.status(400).json({ error: 'Maximum 20 topics per group' });
      }

      // Insert with atomic position (MAX subquery inside VALUES — no separate SELECT)
      const { rows: newRows } = await txClient.query(
        `INSERT INTO hangout_groups (name, description, creator_id, is_main, is_public, max_members, parent_group_id, position)
         VALUES ($1, $2, $3, false, true, 200000, $4,
           (SELECT COALESCE(MAX(position), -1) + 1 FROM hangout_groups WHERE parent_group_id = $4))
         RETURNING *`,
        [sanitizedName, sanitizedDesc, String(user.id), parentId]
      );
      topic = newRows[0];

      // Fix HIGH-01: exclude banned members from bulk propagation
      await txClient.query(
        `INSERT INTO hangout_group_members (group_id, user_id, role)
         SELECT $1, user_id, 'member'
         FROM hangout_group_members
         WHERE group_id = $2 AND (is_banned = false OR is_banned IS NULL)
         ON CONFLICT (group_id, user_id) DO NOTHING`,
        [topic.id, parentId]
      );

      await txClient.query('COMMIT');
    } catch (txErr) {
      await txClient.query('ROLLBACK').catch(() => {});
      throw txErr;
    } finally {
      txClient.release();
    }

    // Fix CRIT-03: broadcast to all connected members
    const io = req.app.get('io');
    if (io) {
      io.to(`hangout:${parentId}`).emit('hangout:topic:created', {
        groupId: parentId,
        topic: { id: topic.id, name: topic.name, description: topic.description || '', position: topic.position, isReadOnly: false, isWallOfFame: false },
      });
    }

    return res.json({
      success: true,
      topic: {
        id: topic.id,
        name: topic.name,
        description: topic.description || '',
        position: topic.position,
        parentGroupId: parentId,
        isReadOnly: false,
        isWallOfFame: false,
      },
    });
  } catch (err) {
    logger.error('createTopic error', { error: err.message, parentId });
    return res.status(500).json({ error: 'Failed to create topic' });
  }
}

// PATCH /api/webapp/hangouts/groups/:id/topics/:topicId
async function updateTopic(req, res) {
  const user = authGuard(req, res); if (!user) return;
  const parentId  = parseInt(req.params.id, 10);
  const topicId   = parseInt(req.params.topicId, 10);
  if (!Number.isFinite(parentId) || !Number.isFinite(topicId)) return res.status(400).json({ error: 'Invalid ID' });

  const { name, description } = req.body;
  if (name !== undefined && !name?.trim()) return res.status(400).json({ error: 'Topic name cannot be empty' });

  // Fix MED-01: content moderation on topic name/description
  try {
    const { assertCleanText } = require('../../../services/contentModerationFilter');
    if (name !== undefined) assertCleanText(name.trim().replace(/<[^>]*>/g, '').slice(0, 100), 'name');
    if (description !== undefined) assertCleanText(String(description || '').trim().replace(/<[^>]*>/g, '').slice(0, 500), 'description');
  } catch (err) {
    if (err.code === 'FORBIDDEN_CONTENT') {
      return res.status(400).json({ error: err.message, code: err.code, field: err.field, categories: err.categories });
    }
    throw err;
  }

  try {
    // Must be owner or admin of the PARENT group
    const { rows: memberRows } = await query(
      `SELECT role FROM hangout_group_members WHERE group_id = $1 AND user_id = $2`,
      [parentId, String(user.id)]
    );
    if (!memberRows.length) return res.status(403).json({ error: 'Not a member' });
    const role = memberRows[0].role;
    if (role !== 'owner' && role !== 'admin' && user.role !== 'admin' && user.role !== 'superadmin') {
      return res.status(403).json({ error: 'Only owner or admin can edit topics' });
    }

    // Verify topic belongs to this parent
    const { rows: topicRows } = await query(
      `SELECT id FROM hangout_groups WHERE id = $1 AND parent_group_id = $2`,
      [topicId, parentId]
    );
    if (!topicRows.length) return res.status(404).json({ error: 'Topic not found' });

    // Build update fields dynamically
    const updates = [];
    const params = [];
    let updatedName;
    let updatedDesc;
    if (name !== undefined) {
      updatedName = name.trim().replace(/<[^>]*>/g, '').slice(0, 100);
      params.push(updatedName);
      updates.push(`name = $${params.length}`);
    }
    if (description !== undefined) {
      updatedDesc = String(description || '').trim().replace(/<[^>]*>/g, '').slice(0, 500);
      params.push(updatedDesc);
      updates.push(`description = $${params.length}`);
    }
    if (!updates.length) return res.status(400).json({ error: 'Nothing to update' });

    params.push(topicId, parentId);
    const { rows: updated } = await query(
      `UPDATE hangout_groups SET ${updates.join(', ')} WHERE id = $${params.length - 1} AND parent_group_id = $${params.length} RETURNING id, name, description, position, is_read_only, is_wall_of_fame`,
      params
    );
    if (!updated.length) return res.status(404).json({ error: 'Topic not found' });

    // Fix CRIT-03: broadcast to all connected members
    const io = req.app.get('io');
    if (io) {
      io.to(`hangout:${parentId}`).emit('hangout:topic:updated', {
        groupId: parentId,
        topic: {
          id: topicId,
          name: updated[0].name,
          description: updated[0].description || '',
          position: updated[0].position,
          isReadOnly: !!updated[0].is_read_only,
          isWallOfFame: !!updated[0].is_wall_of_fame,
        },
      });
    }

    return res.json({
      success: true,
      topic: {
        id: updated[0].id,
        name: updated[0].name,
        description: updated[0].description || '',
        position: updated[0].position,
        parentGroupId: parentId,
        isReadOnly: !!updated[0].is_read_only,
        isWallOfFame: !!updated[0].is_wall_of_fame,
      },
    });
  } catch (err) {
    logger.error('updateTopic error', { error: err.message });
    return res.status(500).json({ error: 'Failed to update topic' });
  }
}

// DELETE /api/webapp/hangouts/groups/:id/topics/:topicId
async function deleteTopic(req, res) {
  const user = authGuard(req, res); if (!user) return;
  const parentId  = parseInt(req.params.id, 10);
  const topicId   = parseInt(req.params.topicId, 10);
  if (!Number.isFinite(parentId) || !Number.isFinite(topicId)) return res.status(400).json({ error: 'Invalid ID' });

  try {
    // Must be owner of the parent group (not just admin — deletion is destructive)
    const { rows: memberRows } = await query(
      `SELECT role FROM hangout_group_members WHERE group_id = $1 AND user_id = $2`,
      [parentId, String(user.id)]
    );
    if (!memberRows.length) return res.status(403).json({ error: 'Not a member' });
    const role = memberRows[0].role;
    if (role !== 'owner' && user.role !== 'admin' && user.role !== 'superadmin') {
      return res.status(403).json({ error: 'Only the group owner can delete topics' });
    }

    // Delete messages first, then the group row — both in one transaction
    const txDel = await getClient();
    let delRowCount;
    try {
      await txDel.query('BEGIN');
      await txDel.query('DELETE FROM chat_messages WHERE room = $1', [`hangout:${topicId}`]);
      const { rowCount } = await txDel.query(
        `DELETE FROM hangout_groups WHERE id = $1 AND parent_group_id = $2`,
        [topicId, parentId]
      );
      delRowCount = rowCount;
      if (delRowCount === 0) {
        await txDel.query('ROLLBACK');
        return res.status(404).json({ error: 'Topic not found' });
      }
      await txDel.query('COMMIT');
    } catch (txDelErr) {
      await txDel.query('ROLLBACK').catch(() => {});
      throw txDelErr;
    } finally {
      txDel.release();
    }

    // Fix CRIT-03: broadcast to all connected members
    const io = req.app.get('io');
    if (io) {
      io.to(`hangout:${parentId}`).emit('hangout:topic:deleted', { groupId: parentId, topicId });
    }

    return res.json({ success: true });
  } catch (err) {
    logger.error('deleteTopic error', { error: err.message });
    return res.status(500).json({ error: 'Failed to delete topic' });
  }
}

// PATCH /api/webapp/hangouts/groups/:id/members/me/first-visit
const markFirstVisitDone = async (req, res) => {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });
  try {
    await query(
      `UPDATE hangout_group_members SET first_topic_visit_done = true WHERE group_id = $1 AND user_id = $2`,
      [groupId, String(user.id)]
    );
    return res.json({ success: true });
  } catch (err) {
    logger.error('markFirstVisitDone error', err);
    return res.status(500).json({ error: 'Failed to update' });
  }
};

module.exports = {
  listGroups,
  createGroup,
  getGroup,
  getPublicGroup,
  joinGroup,
  leaveGroup,
  deleteGroup,
  updateGroup,
  updateGroupAvatar,
  kickMember,
  updateMemberRole,
  getMessages,
  sendMessage,
  markAsRead,
  discoverGroups,
  requestJoinGroup,
  getJoinRequests,
  handleJoinRequest,
  banMember,
  unbanMember,
  muteMember,
  unmuteMember,
  promoteMember,
  demoteMember,
  getModerationAudit,
  pinMessage,
  unpinMessage,
  getPinnedMessages,
  updateGroupSettings,
  transferOwnership,
  getInviteLink,
  revokeInviteLink,
  joinByInvite,
  updateNotificationMode,
  adminDeleteMessage,
  editMessage,
  deleteMessage,
  searchMessages,
  toggleReaction,
  getReactions,
  linkTelegramGroup,
  unlinkTelegramGroup,
  getVideoChatStatus,
  startCall,
  joinCall,
  endCall,
  leaveCall,
  refreshCallToken,
  muteCallParticipant,
  kickCallParticipant,
  forwardMessage,
  pinGroup,
  muteGroupForUser,
  markMessageRead,
  notifyOnlineMembers,
  createTopic,
  updateTopic,
  deleteTopic,
  markFirstVisitDone,
  ensureMainGroupMembership,
};

// ── LiveKit video calls ──────────────────────────────────────────────────────

const livekitService = require('../../../services/livekitService');
const { randomBytes } = require('crypto');

// ── Video-call shared helpers ─────────────────────────────────────────────────

// Notify all hangout members that a call has started (push).
// Excludes the starter; respects per-member notification_mode (skips 'muted').
async function notifyCallStartedToMembers(groupId, callId, starter, starterDisplayName) {
  let PushNotificationService;
  try {
    PushNotificationService = require('../../../services/pushNotificationService');
  } catch (err) {
    logger.warn('notifyCallStartedToMembers: push service unavailable', { error: err.message });
    return;
  }

  const { rows: memberRows } = await query(
    `SELECT user_id FROM hangout_group_members
     WHERE group_id = $1 AND user_id <> $2
       AND is_banned = FALSE
       AND COALESCE(notification_mode, 'all') <> 'muted'`,
    [groupId, starter.id]
  );
  if (memberRows.length === 0) return;
  const memberIds = memberRows.map((r) => String(r.user_id));

  const { rows: gnRows } = await query(
    'SELECT name FROM hangout_groups WHERE id = $1',
    [groupId]
  );
  const groupName = gnRows[0]?.name || 'a hangout';
  const startedBy = starterDisplayName || 'Someone';

  await PushNotificationService.sendToUsers(memberIds, {
    title: `📞 Call in ${groupName}`,
    body: `${startedBy} started a video call — tap to join`,
    url: `/chat/${groupId}`,
    tag: `hangout-call-${callId}`,
  }, { notifType: 'hangouts' });
}

// Helper: can this user moderate the active call in this group?
// Group owners/mods always can; the call's creator can for the lifetime of
// their own call (matches the moderator-grant rule in generateCallAccess).
async function canModerateCall(groupId, userId) {
  if (await isOwnerOrMod(groupId, userId)) return true;
  const { rows } = await query(
    `SELECT 1 FROM hangout_video_calls
     WHERE group_id = $1 AND status = 'active' AND creator_id = $2 LIMIT 1`,
    [groupId, userId]
  );
  return rows.length > 0;
}

function emitToHangoutGroup(groupId, event, data) {
  const io = socketSingleton.get ? socketSingleton.get() : socketSingleton;
  if (io) io.to(`hangout:${groupId}`).emit(event, data);
}

async function getActiveParticipantCount(callId) {
  const { rows: [{ count }] } = await query(
    'SELECT COUNT(*)::int AS count FROM hangout_call_participants WHERE call_id = $1 AND left_at IS NULL',
    [callId]
  );
  return count;
}

const MAX_CALL_PARTICIPANTS = parseInt(process.env.MAX_CALL_PARTICIPANTS || '50', 10);
// How long to wait after the last participant leaves before auto-ending the
// call. Covers page reloads / network blips so a single refresh doesn't kill
// the call for the next person, while still clearing ghost "Join call" banners.
const EMPTY_CALL_GRACE_MS = parseInt(process.env.HANGOUT_EMPTY_CALL_GRACE_MS || '30000', 10);
const CALL_KICK_TTL_SECONDS = 10 * 60;

// LiveKit identities are `${userId}-${randomHex}`. Strip only the LAST
// segment so user ids that themselves contain '-' still resolve correctly.
function userIdFromIdentity(identity) {
  const raw = String(identity || '');
  const idx = raw.lastIndexOf('-');
  return idx > 0 ? raw.slice(0, idx) : raw;
}

// Who started the call — returned with every token so the dock can show the
// host badge and route tips to a real user id (not a display name).
async function getCallHost(callId) {
  try {
    const { rows } = await query(
      `SELECT c.creator_id, u.username, u.first_name
       FROM hangout_video_calls c
       LEFT JOIN users u ON u.id::text = c.creator_id::text
       WHERE c.id = $1`,
      [callId]
    );
    if (!rows[0]) return null;
    return {
      id: String(rows[0].creator_id),
      name: rows[0].first_name || rows[0].username || null,
    };
  } catch (_) {
    return null;
  }
}

// Single place that marks a call ended, closes participant rows, clears the
// cache, tears down the LiveKit room (so nobody stays connected to a "dead"
// call) and tells every client in the hangout.
async function finishCall(groupId, callId, roomName, endedBy = null) {
  const { rowCount } = await query(
    `UPDATE hangout_video_calls SET status = 'ended', ended_at = NOW(), ended_by = COALESCE($1, ended_by)
     WHERE id = $2 AND status = 'active'`,
    [endedBy, callId]
  );
  await query(
    'UPDATE hangout_call_participants SET left_at = NOW() WHERE call_id = $1 AND left_at IS NULL',
    [callId]
  ).catch(() => {});
  getRedis().del(`hangout:active_call:${groupId}`).catch(() => {});
  if (roomName) {
    try {
      await livekitService.getRoomClient().deleteRoom(roomName);
    } catch (lkErr) {
      // Room may already be gone (everyone left) — that's fine.
      logger.debug?.('finishCall: deleteRoom skipped', { roomName, error: lkErr.message });
    }
  }
  if (rowCount > 0) emitToHangoutGroup(groupId, 'hangout:call:ended', { groupId, callId });
  return rowCount > 0;
}

// Auto-end a call that nobody is in anymore (after a grace period).
const _emptyCallTimers = new Map();
function scheduleEmptyCallCheck(groupId, callId, roomName) {
  const key = String(callId);
  if (_emptyCallTimers.has(key)) clearTimeout(_emptyCallTimers.get(key));
  const timer = setTimeout(async () => {
    _emptyCallTimers.delete(key);
    try {
      const { rows } = await query(
        "SELECT 1 FROM hangout_video_calls WHERE id = $1 AND status = 'active'",
        [callId]
      );
      if (rows.length === 0) return;
      if ((await getActiveParticipantCount(callId)) > 0) return;
      // Double-check against LiveKit itself — a second tab of the same user
      // shares one DB participant row but is a separate LiveKit participant.
      const live = await livekitService.listParticipants(roomName);
      if (live.length > 0) return;
      await finishCall(groupId, callId, roomName, null);
      logger.info(`auto-ended empty hangout call group=${groupId} call=${callId}`);
    } catch (err) {
      logger.warn('scheduleEmptyCallCheck failed', { groupId, callId, error: err.message });
    }
  }, EMPTY_CALL_GRACE_MS);
  if (typeof timer.unref === 'function') timer.unref();
  _emptyCallTimers.set(key, timer);
}

async function isKickedFromCall(callId, userId) {
  try {
    return !!(await getRedis().get(`hangout:call_kicked:${callId}:${userId}`));
  } catch (_) {
    return false;
  }
}

async function validateUserGroupAccess(userId, groupId, language, res) {
  await ensureMainGroupMembership(userId);
  await ensureLanguageGroupMembership(userId, language);
  const member = await isMember(groupId, userId);
  if (!member) { res.status(403).json({ error: 'Not a member of this group' }); return false; }
  return true;
}

async function checkPaidHangoutAccess(groupId, user, res) {
  const { rows: [grp] } = await query(
    `SELECT id, is_paid, price_usd, parent_group_id FROM hangout_groups WHERE id = $1`,
    [groupId]
  );
  if (!grp) { res.status(404).json({ error: 'Group not found' }); return false; }

  const ownerMod = await isOwnerOrMod(groupId, user.id);

  // PRIME co-founder hangouts (Santino's + Lex's, plus child topics): PRIME monthly-and-up only.
  // Mirrors the joinGroup gate so start/join call cannot be reached via a stale membership.
  if (isPrimeCoFounderHangout(groupId, grp.parent_group_id) && !ownerMod) {
    const EntitlementAccessService = require('../../../services/entitlementAccessService');
    const qualifies = await EntitlementAccessService.hasQualifyingPrimeEntitlement(user.id);
    if (!qualifies) {
      res.status(402).json({
        error: 'PRIME membership required',
        code: 'PRIME_REQUIRED',
        requiresPrime: true,
        subscribeUrl: '/subscribe',
      });
      return false;
    }
  }

  if (grp.is_paid && parseFloat(grp.price_usd || 0) > 0) {
    if (!ownerMod) {
      const EntitlementAccessService = require('../../../services/entitlementAccessService');
      const result = await EntitlementAccessService.hasResourceAccess(String(user.id), 'hangout', String(groupId));
      if (!result.allowed) {
        res.status(402).json({ error: 'Paid hangout — access required to join call', code: 'PAID_ACCESS_REQUIRED' });
        return false;
      }
    }
  }
  return true;
}

// Generates a LiveKit token, upserts the participant row, and returns the call response payload.
// Does NOT handle capacity checks — callers must do that before invoking.
// Each mint gets a unique 4-byte hex suffix appended to the identity so that the same user
// opening two browser tabs is treated as two distinct LiveKit participants (B1 fix).
async function generateCallAccess(groupId, callId, roomName, user) {
  const displayName = user.firstName || user.first_name || user.username || 'User';
  const isOwnerMod = await isOwnerOrMod(groupId, user.id);
  // Per-call moderator: the user who started this specific call retains
  // moderator grants for its full lifetime — even on rejoin/refresh.
  const { rows: callRows } = await query(
    'SELECT creator_id FROM hangout_video_calls WHERE id = $1',
    [callId]
  );
  const isCallCreator = callRows.length > 0
    && String(callRows[0].creator_id) === String(user.id);
  const isModerator = isOwnerMod || isCallCreator;
  const ttl = isModerator ? 4 * 3600 : 2 * 3600;
  const suffix = randomBytes(4).toString('hex');
  const identityOverride = `${user.id}-${suffix}`;
  // All hangout participants can publish audio + video — only roomAdmin and
  // canPublishData are restricted to moderators. Without this override, non-mods
  // receive canPublish=false from the LiveKit service default and join as audience-only.
  const token = await livekitService.generateToken(
    roomName,
    String(user.id),
    displayName,
    isModerator,
    { ttlSeconds: ttl, identityOverride, canPublishAudio: true, canPublishVideo: true },
  );
  // Super-god: skip participant row so participant_count trigger doesn't bump.
  const EntitlementAccessServiceHo = require('../../../services/entitlementAccessService');
  if (!EntitlementAccessServiceHo.isSuperGod(user.id)) {
    await query(
      `INSERT INTO hangout_call_participants (call_id, user_id, display_name, joined_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (call_id, user_id) DO UPDATE SET left_at = NULL, joined_at = EXCLUDED.joined_at`,
      [callId, user.id, displayName]
    );
  }
  const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
  const host = await getCallHost(callId);
  return { token, livekitUrl: livekitService.LIVEKIT_WS_URL, roomName, expiresAt, callId, isModerator, host };
}

// ── Video-call controllers ────────────────────────────────────────────────────

// POST /api/webapp/hangouts/groups/:id/call/start
async function startCall(req, res) {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    if (!(await validateUserGroupAccess(user.id, groupId, user.language, res))) return;

    if (!(await checkPaidHangoutAccess(groupId, user, res))) return;

    const roomName = `hangout-${groupId}`;

    await query(
      `UPDATE hangout_video_calls SET status = 'ended', ended_at = NOW()
       WHERE group_id = $1 AND status = 'active'
         AND created_at < NOW() - INTERVAL '6 hours'`,
      [groupId]
    );

    // If an active call already exists, join it instead of creating a new one
    const { rows: existing } = await query(
      `SELECT id, room_name FROM hangout_video_calls
       WHERE group_id=$1 AND status='active' ORDER BY created_at DESC LIMIT 1`,
      [groupId]
    );

    if (existing.length > 0) {
      const { id: existingCallId, room_name: activeRoomName } = existing[0];
      // Same gates as joinCall — "start" on a group with a live call is a join.
      if (await isKickedFromCall(existingCallId, user.id)) {
        return res.status(403).json({ error: 'You were removed from this call', code: 'CALL_KICKED' });
      }
      if ((await getActiveParticipantCount(existingCallId)) >= MAX_CALL_PARTICIPANTS) {
        return res.status(409).json({ error: 'Call is full', code: 'CALL_FULL' });
      }
      return res.json(await generateCallAccess(groupId, existingCallId, activeRoomName, user));
    }

    let callId;
    try {
      // Create a new call record — participant_count starts at 0 (trigger will increment after participant insert)
      const { rows: created } = await query(
        `INSERT INTO hangout_video_calls (group_id, creator_id, room_name, status, participant_count)
         VALUES ($1, $2, $3, 'active', 0)
         RETURNING id`,
        [groupId, user.id, roomName]
      );
      callId = created[0].id;
    } catch (insertErr) {
      if (insertErr.code === '23505') {
        // Unique-index collision: concurrent startCall won the race — join the existing call
        const { rows: race } = await query(
          `SELECT id, room_name FROM hangout_video_calls WHERE group_id=$1 AND status='active' ORDER BY created_at DESC LIMIT 1`,
          [groupId]
        );
        if (race.length > 0) {
          return res.json(await generateCallAccess(groupId, race[0].id, race[0].room_name, user));
        }
      }
      throw insertErr;
    }

    const displayName = user.firstName || user.first_name || user.username || 'User';
    // Insert creator as first participant — trigger sets participant_count to 1.
    // Super-god: skip so their QA presence doesn't inflate the count.
    const EntitlementAccessServiceStart = require('../../../services/entitlementAccessService');
    if (!EntitlementAccessServiceStart.isSuperGod(user.id)) {
      await query(
        `INSERT INTO hangout_call_participants (call_id, user_id, display_name, joined_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (call_id, user_id) DO UPDATE SET left_at = NULL, joined_at = EXCLUDED.joined_at`,
        [callId, user.id, displayName]
      );
    }
    // Creator of a new call is always owner/mod — use 4h TTL.
    // Per-mint suffix so opening a second tab doesn't kick the first (B1 fix).
    const creatorSuffix = randomBytes(4).toString('hex');
    const creatorIdentity = `${user.id}-${creatorSuffix}`;
    const ttlCreator = 4 * 3600;
    const token = await livekitService.generateToken(
      roomName,
      String(user.id),
      displayName,
      true,
      { ttlSeconds: ttlCreator, identityOverride: creatorIdentity, canPublishAudio: true, canPublishVideo: true },
    );
    const expiresAt = new Date(Date.now() + ttlCreator * 1000).toISOString();

    emitToHangoutGroup(groupId, 'hangout:call:started', {
      groupId,
      callId,
      startedBy: { id: String(user.id), firstName: user.firstName || user.first_name, username: user.username },
    });

    // Cache active call for 60s so listGroups can skip the DB sub-query
    getRedis().set(`hangout:active_call:${groupId}`, JSON.stringify({ id: callId, roomName, participantCount: 1 }), 'EX', 60).catch(() => {});

    // Fire-and-forget push notifications so members not currently in the
    // hangout's socket room (other tabs, app closed, other webapp pages)
    // still hear about the call. Skips users with notification_mode='muted'.
    notifyCallStartedToMembers(groupId, callId, user, displayName).catch((err) =>
      logger.warn('startCall push dispatch failed', { groupId, callId, error: err.message })
    );

    logger.info(`startCall: group=${groupId} call=${callId} user=${user.id}`);
    return res.json({
      token, livekitUrl: livekitService.LIVEKIT_WS_URL, roomName, expiresAt, callId,
      isModerator: true,
      host: { id: String(user.id), name: displayName },
    });
  } catch (err) {
    logger.error('startCall error', err);
    return res.status(500).json({ error: 'Failed to start call' });
  }
}

// POST /api/webapp/hangouts/groups/:id/call/join
async function joinCall(req, res) {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    if (!(await validateUserGroupAccess(user.id, groupId, user.language, res))) return;

    if (!(await checkPaidHangoutAccess(groupId, user, res))) return;

    const { rows } = await query(
      `SELECT id, room_name FROM hangout_video_calls
       WHERE group_id=$1 AND status='active' ORDER BY created_at DESC LIMIT 1`,
      [groupId]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'No active call for this group' });

    const existingCall = rows[0];
    const { id: callId, room_name: roomName } = existingCall;

    if (await isKickedFromCall(callId, user.id)) {
      return res.status(403).json({ error: 'You were removed from this call', code: 'CALL_KICKED' });
    }

    // Participant cap check — a user re-joining (second tab / reconnect) already
    // holds a seat, so don't count them against the cap.
    const { rows: seatRows } = await query(
      'SELECT 1 FROM hangout_call_participants WHERE call_id = $1 AND user_id = $2 AND left_at IS NULL',
      [callId, user.id]
    );
    const participantCount = await getActiveParticipantCount(existingCall.id);
    if (seatRows.length === 0 && participantCount >= MAX_CALL_PARTICIPANTS) {
      return res.status(409).json({ error: 'Call is full', code: 'CALL_FULL' });
    }

    const result = await generateCallAccess(groupId, callId, roomName, user);
    const newCount = await getActiveParticipantCount(callId);

    emitToHangoutGroup(groupId, 'hangout:call:participant-joined', {
      groupId,
      callId,
      participantCount: newCount,
      user: { id: user.id, firstName: user.firstName || user.first_name, username: user.username },
    });

    return res.json(result);
  } catch (err) {
    logger.error('joinCall error', err);
    return res.status(500).json({ error: 'Failed to join call' });
  }
}

// POST /api/webapp/hangouts/groups/:id/call/end
async function endCall(req, res) {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    const isAdminRole = (user.role || '').toLowerCase() === 'admin' || (user.role || '').toLowerCase() === 'superadmin';

    const { rows } = await query(
      `SELECT id, creator_id, room_name FROM hangout_video_calls WHERE group_id=$1 AND status='active' ORDER BY created_at DESC LIMIT 1`,
      [groupId]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'No active call to end' });

    const { id: callId, creator_id, room_name: roomName } = rows[0];
    const isCallCreator = String(creator_id) === String(user.id);
    const isGroupOwnerOrMod = await isOwnerOrMod(groupId, user.id);
    if (!isAdminRole && !isCallCreator && !isGroupOwnerOrMod) {
      return res.status(403).json({ error: 'Only the call creator, group owner/moderator, or an admin can end the call' });
    }

    // finishCall also deletes the LiveKit room — before this, "ending" a call
    // only flipped the DB row and everyone stayed connected to the media room.
    await finishCall(groupId, callId, roomName, user.id);

    logger.info(`endCall: group=${groupId} call=${callId} endedBy=${user.id}`);
    return res.json({ success: true });
  } catch (err) {
    logger.error('endCall error', err);
    return res.status(500).json({ error: 'Failed to end call' });
  }
}

// POST /api/webapp/hangouts/groups/:id/call/leave
async function leaveCall(req, res) {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    if (!(await isMember(groupId, user.id))) return res.status(403).json({ error: 'Not a member of this group' });

    const { rows: callRows } = await query(
      `SELECT id, room_name FROM hangout_video_calls WHERE group_id=$1 AND status='active' ORDER BY created_at DESC LIMIT 1`,
      [groupId]
    );
    if (callRows.length === 0) return res.status(404).json({ error: 'No active call for this group' });

    const callId = callRows[0].id;
    const roomName = callRows[0].room_name;
    await query(
      `UPDATE hangout_call_participants SET left_at = NOW()
       WHERE call_id = $1 AND user_id = $2 AND left_at IS NULL`,
      [callId, user.id]
    );

    const count = await getActiveParticipantCount(callId);
    getRedis().del(`hangout:active_call:${groupId}`).catch(() => {});
    emitToHangoutGroup(groupId, 'hangout:call:participant-left', {
      callId,
      groupId,
      user: { userId: user.id },
      participantCount: count,
    });

    // Last one out: end the call after a short grace period so the hangout
    // doesn't keep advertising a ghost "Join call" banner for hours.
    if (count === 0) scheduleEmptyCallCheck(groupId, callId, roomName);

    return res.json({ ok: true, participantCount: count });
  } catch (err) {
    logger.error('leaveCall error', err);
    return res.status(500).json({ error: 'Failed to leave call' });
  }
}

// POST /api/webapp/hangouts/groups/:id/call/token/refresh
// Re-mints a LiveKit token for an already-active call without touching participant rows.
// The frontend calls this before the existing token expires (e.g. every ~90 min for 2h tokens).
// Returns: { token, livekitUrl, roomName, expiresAt }
async function refreshCallToken(req, res) {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    // Membership check — same gate as joinCall
    if (!(await validateUserGroupAccess(user.id, groupId, user.language, res))) return;

    // Confirm there is an active call for this group
    const { rows } = await query(
      `SELECT id, room_name FROM hangout_video_calls
       WHERE group_id = $1 AND status = 'active' ORDER BY created_at DESC LIMIT 1`,
      [groupId]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'No active call for this group' });

    const { id: callId, room_name: roomName } = rows[0];

    // Confirm the user is currently a participant (joined but not yet left)
    const { rows: partRows } = await query(
      `SELECT 1 FROM hangout_call_participants
       WHERE call_id = $1 AND user_id = $2 AND left_at IS NULL`,
      [callId, user.id]
    );
    if (partRows.length === 0) {
      return res.status(403).json({ error: 'You are not an active participant in this call' });
    }

    // Mint a fresh token with a new per-mint suffix (multi-tab safety)
    const displayName = user.firstName || user.first_name || user.username || 'User';
    const isOwnerMod = await isOwnerOrMod(groupId, user.id);
    // Per-call moderator: the call's creator keeps mod grants on token refresh.
    const { rows: callRows } = await query(
      'SELECT creator_id FROM hangout_video_calls WHERE id = $1',
      [callId]
    );
    const isCallCreator = callRows.length > 0
      && String(callRows[0].creator_id) === String(user.id);
    const isModerator = isOwnerMod || isCallCreator;
    const ttl = isModerator ? 4 * 3600 : 2 * 3600;
    const suffix = randomBytes(4).toString('hex');
    const identityOverride = `${user.id}-${suffix}`;
    // canPublish* MUST be passed explicitly: the service default makes
    // non-moderators subscribe-only, so a refreshed token used to silently
    // turn regular members into audience after reconnecting.
    const token = await livekitService.generateToken(
      roomName,
      String(user.id),
      displayName,
      isModerator,
      { ttlSeconds: ttl, identityOverride, canPublishAudio: true, canPublishVideo: true },
    );
    const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();

    logger.info(`refreshCallToken: group=${groupId} call=${callId} user=${user.id}`);
    return res.json({ token, livekitUrl: livekitService.LIVEKIT_WS_URL, roomName, expiresAt, callId, isModerator });
  } catch (err) {
    logger.error('refreshCallToken error', err);
    return res.status(500).json({ error: 'Failed to refresh call token' });
  }
}

// POST /api/webapp/hangouts/groups/:id/link-telegram
async function linkTelegramGroup(req, res) {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  const { telegramChatId, telegramInviteLink } = req.body;
  if (!telegramChatId) return res.status(400).json({ error: 'telegramChatId is required' });

  try {
    // Only owner or admin can link
    const { rows: memberRows } = await query(
      `SELECT role FROM hangout_group_members WHERE group_id=$1 AND user_id=$2`,
      [groupId, user.id]
    );
    const isAdminRole = (user.role || '').toLowerCase() === 'admin' || (user.role || '').toLowerCase() === 'superadmin';
    if (!isAdminRole && (!memberRows[0] || memberRows[0].role !== 'owner')) {
      return res.status(403).json({ error: 'Only the group owner can link a Telegram group' });
    }

    await query(
      `UPDATE hangout_groups SET telegram_chat_id = $1, telegram_invite_link = $2 WHERE id = $3`,
      [telegramChatId, telegramInviteLink || null, groupId]
    );

    // Invalidate security cache so newly linked group is recognized immediately
    invalidateLinkedCache();

    return res.json({ success: true });
  } catch (err) {
    logger.error('linkTelegramGroup error', err);
    return res.status(500).json({ error: 'Failed to link Telegram group' });
  }
}

// GET /api/webapp/hangouts/groups/:id/video-chat-status
async function getVideoChatStatus(req, res) {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    const { rows } = await query(
      `SELECT telegram_chat_id, telegram_invite_link FROM hangout_groups WHERE id = $1`,
      [groupId]
    );

    if (rows.length === 0) return res.status(404).json({ error: 'Group not found' });

    // CRIT-02: membership gate — Telegram invite links must not leak to non-members
    const role = (user.role || '').toLowerCase();
    if (role !== 'admin' && role !== 'superadmin') {
      const { rows: memberCheck } = await query(
        'SELECT 1 FROM hangout_group_members WHERE group_id=$1 AND user_id=$2 AND (is_banned IS NULL OR is_banned=false)',
        [groupId, user.id]
      );
      if (memberCheck.length === 0) return res.status(403).json({ error: 'Not a member of this group' });
    }

    const { telegram_chat_id, telegram_invite_link } = rows[0];

    if (!telegram_chat_id) {
      return res.json({ active: false, inviteLink: null });
    }

    // Check in-memory cache first (30s TTL)
    const cacheKey = String(telegram_chat_id);
    const cached = _videoChatCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < VIDEO_CHAT_CACHE_TTL) {
      return res.json({ active: cached.active, inviteLink: telegram_invite_link || null });
    }

    let active = false;
    try {
      const botToken = process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
      const resp = await fetch(`https://api.telegram.org/bot${botToken}/getChat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: telegram_chat_id }),
        signal: AbortSignal.timeout(5000),
      });
      const data = await resp.json();
      active = !!(data.ok && data.result && data.result.video_chat && data.result.video_chat.has_participants);
    } catch (tgErr) {
      logger.warn(`getVideoChatStatus: Telegram getChat failed for ${telegram_chat_id}: ${tgErr.message}`);
      active = false;
    }

    _videoChatCache.set(cacheKey, { active, ts: Date.now() });
    return res.json({ active, inviteLink: telegram_invite_link || null });
  } catch (err) {
    logger.error('getVideoChatStatus error', err);
    return res.status(500).json({ error: 'Failed to get video chat status' });
  }
}

// POST /api/webapp/hangouts/groups/:id/unlink-telegram
async function unlinkTelegramGroup(req, res) {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });

  try {
    // Only owner or admin can unlink
    const { rows: memberRows } = await query(
      `SELECT role FROM hangout_group_members WHERE group_id=$1 AND user_id=$2`,
      [groupId, user.id]
    );
    const isAdminRole = (user.role || '').toLowerCase() === 'admin' || (user.role || '').toLowerCase() === 'superadmin';
    if (!isAdminRole && (!memberRows[0] || memberRows[0].role !== 'owner')) {
      return res.status(403).json({ error: 'Only the group owner can unlink a Telegram group' });
    }

    // Fetch old telegram_chat_id before clearing so we can invalidate the correct cache key
    const { rows: oldRows } = await query(
      `SELECT telegram_chat_id FROM hangout_groups WHERE id = $1`, [groupId]
    );
    await query(
      `UPDATE hangout_groups SET telegram_chat_id = NULL, telegram_invite_link = NULL WHERE id = $1`,
      [groupId]
    );

    invalidateLinkedCache();
    if (oldRows[0]?.telegram_chat_id) {
      _videoChatCache.delete(String(oldRows[0].telegram_chat_id));
    }

    return res.json({ success: true });
  } catch (err) {
    logger.error('unlinkTelegramGroup error', err);
    return res.status(500).json({ error: 'Failed to unlink Telegram group' });
  }
}

// POST /api/webapp/hangouts/groups/:id/call/mute-participant
async function muteCallParticipant(req, res) {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  const { identity } = req.body || {};
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });
  if (!identity || typeof identity !== 'string') return res.status(400).json({ error: 'identity required' });

  try {
    if (!(await canModerateCall(groupId, user.id))) return res.status(403).json({ error: 'Not authorized' });
    const { rows } = await query(
      `SELECT room_name FROM hangout_video_calls
       WHERE group_id=$1 AND status='active' ORDER BY created_at DESC LIMIT 1`,
      [groupId]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'No active call' });
    const { room_name: roomName } = rows[0];

    const roomClient = livekitService.getRoomClient();
    const participant = await roomClient.getParticipant(roomName, identity);
    const tracks = participant?.tracks || [];
    let mutedCount = 0;
    for (const t of tracks) {
      try {
        await roomClient.mutePublishedTrack(roomName, identity, t.sid, true);
        mutedCount++;
      } catch (trackErr) {
        logger.warn('hangout mute: track failed', { error: trackErr.message });
      }
    }
    logger.info(`muteCallParticipant: group=${groupId} identity=${identity} mutedCount=${mutedCount} by=${user.id}`);
    return res.json({ success: true, mutedCount });
  } catch (err) {
    logger.error('muteCallParticipant error', err);
    return res.status(500).json({ error: 'Failed to mute participant' });
  }
}

// POST /api/webapp/hangouts/groups/:id/call/kick-participant
async function kickCallParticipant(req, res) {
  const user = authGuard(req, res); if (!user) return;
  const groupId = parseInt(req.params.id, 10);
  const { identity } = req.body || {};
  if (!Number.isFinite(groupId) || groupId <= 0) return res.status(400).json({ error: 'Invalid group ID' });
  if (!identity || typeof identity !== 'string') return res.status(400).json({ error: 'identity required' });

  try {
    if (!(await canModerateCall(groupId, user.id))) return res.status(403).json({ error: 'Not authorized' });
    const { rows } = await query(
      `SELECT id, room_name, creator_id FROM hangout_video_calls
       WHERE group_id=$1 AND status='active' ORDER BY created_at DESC LIMIT 1`,
      [groupId]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'No active call' });
    const { id: callId, room_name: roomName } = rows[0];

    const targetUserId = userIdFromIdentity(identity);
    if (String(targetUserId) === String(user.id)) {
      return res.status(400).json({ error: 'You cannot remove yourself' });
    }
    // Regular call-creators can't remove group staff; staff can't remove the group creator.
    const { rows: [grp] } = await query('SELECT creator_id FROM hangout_groups WHERE id = $1', [groupId]);
    if (grp && String(grp.creator_id) === String(targetUserId)) {
      return res.status(403).json({ error: 'The hangout owner cannot be removed from the call' });
    }
    if (!(await isOwnerOrMod(groupId, user.id)) && (await isOwnerOrMod(groupId, targetUserId))) {
      return res.status(403).json({ error: 'Only staff can remove another moderator' });
    }

    const roomClient = livekitService.getRoomClient();
    // Remove EVERY connection of that user (multi-tab identities share the prefix)
    let removed = 0;
    try {
      const live = await livekitService.listParticipants(roomName);
      const targets = live
        .map((p) => p.identity)
        .filter((idt) => idt === identity || userIdFromIdentity(idt) === String(targetUserId));
      if (!targets.includes(identity)) targets.push(identity);
      for (const idt of targets) {
        try { await roomClient.removeParticipant(roomName, idt); removed++; }
        catch (lkErr) { logger.warn('hangout kick: removeParticipant failed', { identity: idt, error: lkErr.message }); }
      }
    } catch (lkErr) {
      logger.warn('hangout kick: listParticipants failed', { error: lkErr.message });
    }

    // Block immediate rejoin to this call and close their participant row
    getRedis().set(`hangout:call_kicked:${callId}:${targetUserId}`, '1', 'EX', CALL_KICK_TTL_SECONDS).catch(() => {});
    await query(
      'UPDATE hangout_call_participants SET left_at = NOW() WHERE call_id = $1 AND user_id = $2 AND left_at IS NULL',
      [callId, targetUserId]
    ).catch(() => {});
    emitToUsers([String(targetUserId)], 'hangout:call:kicked', { groupId, callId });
    const count = await getActiveParticipantCount(callId);
    emitToHangoutGroup(groupId, 'hangout:call:participant-left', {
      callId, groupId, user: { userId: String(targetUserId) }, participantCount: count,
    });
    auditModeration(groupId, user.id, targetUserId, 'call_kick', null, { callId }).catch(() => {});

    logger.info(`kickCallParticipant: group=${groupId} identity=${identity} removed=${removed} by=${user.id}`);
    return res.json({ success: true, removed });
  } catch (err) {
    logger.error('kickCallParticipant error', err);
    return res.status(500).json({ error: 'Failed to kick participant' });
  }
}
