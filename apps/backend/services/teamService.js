/**
 * teamService.js
 * ──────────────
 * CRUD for Team Hub: membership, group chat, and approvals.
 *
 * Uses `query` from `../config/postgres` per CLAUDE.md rules for services/.
 */

'use strict';

const { query } = require('../config/postgres');
const logger = require('../utils/logger');

const VALID_ROLES = ['creator', 'debugger', 'marketing', 'cs', 'social', 'community', 'admin'];
const VALID_STATUSES = ['pending', 'approved', 'rejected'];

// ─── Membership ──────────────────────────────────────────────────────────────

/**
 * Get a single team member row by user_id.
 * @param {string} userId
 * @returns {object|null}
 */
async function getMember(userId) {
  const { rows } = await query(
    `SELECT id, user_id, role, assigned_by, assigned_at, is_active, notes
       FROM team_members
      WHERE user_id = $1
      LIMIT 1`,
    [String(userId)]
  );
  return rows[0] || null;
}

/**
 * List all team members, optionally filtered by role.
 * @param {string} [role]
 * @returns {object[]}
 */
async function listMembers(role) {
  if (role) {
    const { rows } = await query(
      `SELECT tm.id, tm.user_id, tm.role, tm.assigned_by, tm.assigned_at, tm.is_active, tm.notes,
              u.username,
              COALESCE(NULLIF(TRIM(u.first_name || ' ' || COALESCE(u.last_name, '')), ''), u.username) AS display_name,
              u.photo_file_id AS avatar_url
         FROM team_members tm
         LEFT JOIN users u ON u.id::text = tm.user_id
        WHERE tm.role = $1
        ORDER BY tm.assigned_at DESC`,
      [role]
    );
    return rows;
  }

  const { rows } = await query(
    `SELECT tm.id, tm.user_id, tm.role, tm.assigned_by, tm.assigned_at, tm.is_active, tm.notes,
            u.username,
            COALESCE(NULLIF(TRIM(u.first_name || ' ' || COALESCE(u.last_name, '')), ''), u.username) AS display_name,
            u.photo_file_id AS avatar_url
       FROM team_members tm
       LEFT JOIN users u ON u.id::text = tm.user_id
      ORDER BY tm.assigned_at DESC`
  );
  return rows;
}

/**
 * Assign (or update) a role for a user.  Upserts on user_id.
 * @param {string} userId
 * @param {string} role
 * @param {string} assignedBy  - userId of the admin doing the assignment
 * @param {string} [notes]
 * @returns {object}
 */
async function assignRole(userId, role, assignedBy, notes) {
  if (!VALID_ROLES.includes(role)) {
    throw new Error(`Invalid role: ${role}. Must be one of: ${VALID_ROLES.join(', ')}`);
  }

  const { rows } = await query(
    `INSERT INTO team_members (user_id, role, assigned_by, notes, is_active, assigned_at)
          VALUES ($1, $2, $3, $4, true, NOW())
     ON CONFLICT (user_id) DO UPDATE
       SET role        = EXCLUDED.role,
           assigned_by = EXCLUDED.assigned_by,
           notes       = COALESCE(EXCLUDED.notes, team_members.notes),
           is_active   = true,
           assigned_at = NOW()
     RETURNING id, user_id, role, assigned_by, assigned_at, is_active, notes`,
    [String(userId), role, String(assignedBy), notes || null]
  );

  logger.info('teamService.assignRole', { userId, role, assignedBy });
  return rows[0];
}

/**
 * Soft-remove a team member (set is_active = false).
 * @param {string} userId
 * @returns {object|null}
 */
async function removeRole(userId) {
  const { rows } = await query(
    `UPDATE team_members
        SET is_active = false
      WHERE user_id = $1
      RETURNING id, user_id, role, is_active`,
    [String(userId)]
  );
  logger.info('teamService.removeRole', { userId });
  return rows[0] || null;
}

// ─── Group chat ───────────────────────────────────────────────────────────────

/**
 * Get a group thread by role slug.
 * @param {string} roleSlug
 * @returns {object|null}
 */
async function getGroupThread(roleSlug) {
  const { rows } = await query(
    `SELECT id, role_slug, name
       FROM team_group_threads
      WHERE role_slug = $1
      LIMIT 1`,
    [roleSlug]
  );
  return rows[0] || null;
}

/**
 * Paginated group messages (newest first).
 * @param {string|number} threadId
 * @param {number} [limit=50]
 * @param {string} [before]  - ISO timestamp for cursor-based pagination
 * @returns {object[]}
 */
async function getGroupMessages(threadId, limit = 50, before) {
  const cap = Math.min(Number(limit) || 50, 200);

  if (before) {
    const { rows } = await query(
      `SELECT gm.id, gm.thread_id, gm.sender_id, gm.content, gm.media_url,
              gm.created_at, gm.edited_at,
              u.username,
              COALESCE(NULLIF(TRIM(u.first_name || ' ' || COALESCE(u.last_name, '')), ''), u.username) AS display_name,
              u.photo_file_id AS avatar_url
         FROM team_group_messages gm
         LEFT JOIN users u ON u.id::text = gm.sender_id
        WHERE gm.thread_id = $1
          AND gm.created_at < $2
        ORDER BY gm.created_at DESC
        LIMIT $3`,
      [threadId, before, cap]
    );
    return rows;
  }

  const { rows } = await query(
    `SELECT gm.id, gm.thread_id, gm.sender_id, gm.content, gm.media_url,
            gm.created_at, gm.edited_at,
            u.username,
            COALESCE(NULLIF(TRIM(u.first_name || ' ' || COALESCE(u.last_name, '')), ''), u.username) AS display_name,
            u.photo_file_id AS avatar_url
       FROM team_group_messages gm
       LEFT JOIN users u ON u.id::text = gm.sender_id
      WHERE gm.thread_id = $1
      ORDER BY gm.created_at DESC
      LIMIT $2`,
    [threadId, cap]
  );
  return rows;
}

/**
 * Post a message to a group thread.
 * @param {string|number} threadId
 * @param {string} senderId
 * @param {string} content
 * @param {string} [mediaUrl]
 * @returns {object}
 */
async function postGroupMessage(threadId, senderId, content, mediaUrl) {
  const { rows } = await query(
    `INSERT INTO team_group_messages (thread_id, sender_id, content, media_url, created_at)
          VALUES ($1, $2, $3, $4, NOW())
     RETURNING id, thread_id, sender_id, content, media_url, created_at`,
    [threadId, String(senderId), content, mediaUrl || null]
  );
  return rows[0];
}

// ─── Approvals ────────────────────────────────────────────────────────────────

/**
 * List approvals filtered by status.
 * @param {string} [status='pending']
 * @returns {object[]}
 */
async function getApprovals(status = 'pending') {
  const { rows } = await query(
    `SELECT a.id, a.type, a.payload, a.submitted_by, a.status,
            a.reviewed_by, a.reviewed_at, a.review_note, a.created_at,
            u.username AS submitter_username,
            COALESCE(NULLIF(TRIM(u.first_name || ' ' || COALESCE(u.last_name, '')), ''), u.username) AS submitter_display_name
       FROM team_approvals a
       LEFT JOIN users u ON u.id::text = a.submitted_by
      WHERE a.status = $1
      ORDER BY a.created_at DESC`,
    [status]
  );
  return rows;
}

/**
 * Submit a new approval request.
 * @param {string} type
 * @param {object} payload
 * @param {string} submittedBy  - userId
 * @returns {object}
 */
async function submitApproval(type, payload, submittedBy) {
  const { rows } = await query(
    `INSERT INTO team_approvals (type, payload, submitted_by, status, created_at)
          VALUES ($1, $2::jsonb, $3, 'pending', NOW())
     RETURNING id, type, payload, submitted_by, status, created_at`,
    [type, JSON.stringify(payload), String(submittedBy)]
  );
  logger.info('teamService.submitApproval', { type, submittedBy, id: rows[0].id });
  return rows[0];
}

/**
 * Review an approval (approve or reject).
 * @param {string|number} id
 * @param {string} status  - 'approved' | 'rejected'
 * @param {string} reviewedBy  - userId
 * @param {string} [note]
 * @returns {object|null}
 */
async function reviewApproval(id, status, reviewedBy, note) {
  if (!['approved', 'rejected'].includes(status)) {
    throw new Error(`Invalid review status: ${status}. Must be 'approved' or 'rejected'`);
  }

  const { rows } = await query(
    `UPDATE team_approvals
        SET status      = $2,
            reviewed_by = $3,
            reviewed_at = NOW(),
            review_note = $4
      WHERE id = $1
      RETURNING id, type, payload, submitted_by, status, reviewed_by, reviewed_at, review_note`,
    [id, status, String(reviewedBy), note || null]
  );

  logger.info('teamService.reviewApproval', { id, status, reviewedBy });
  return rows[0] || null;
}

module.exports = {
  getMember,
  listMembers,
  assignRole,
  removeRole,
  getGroupThread,
  getGroupMessages,
  postGroupMessage,
  getApprovals,
  submitApproval,
  reviewApproval,
};
