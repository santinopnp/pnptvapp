/**
 * Team Hub API routes
 * Mounted at /api/team in routes.js
 *
 * Auth: authGuard (session-based) for all routes.
 * Admin-only endpoints additionally check that the caller is Santino
 * (user_id 8599671840) or has team role 'admin'.
 */

'use strict';

const express = require('express');
const router  = express.Router();

const authGuard   = require('../middleware/authGuard');
const teamService = require('../../../services/teamService');
const teamDmService = require('../../../services/teamDmService');
const teamAgentService = require('../../../services/teamAgentService');
const logger = require('../../../utils/logger');

const SANTINO_USER_ID = '8599671840';

// All team routes require session auth
router.use(authGuard);

// ── Admin guard (inline, lightweight) ────────────────────────────────────────
// Checks team_members.role = 'admin'  OR  user_id = SANTINO_USER_ID.
async function requireTeamAdmin(req, res, next) {
  try {
    const userId = String(req.user?.id || req.session?.user?.id);
    if (userId === SANTINO_USER_ID) return next();

    const member = await teamService.getMember(userId);
    if (member && member.is_active && member.role === 'admin') return next();

    return res.status(403).json({ success: false, error: 'Team admin access required.' });
  } catch (err) {
    logger.error('requireTeamAdmin error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Internal error' });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Membership
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/team/me
 * Returns the calling user's team membership + role (or null if not a member).
 */
router.get('/me', async (req, res) => {
  try {
    const userId = String(req.user?.id || req.session?.user?.id);
    const { query } = require('../../../config/postgres');
    const { rows } = await query(
      `SELECT tm.id, tm.user_id, tm.role, tm.is_active, tm.notes,
              u.username,
              COALESCE(NULLIF(TRIM(u.first_name || ' ' || COALESCE(u.last_name, '')), ''), u.username) AS display_name,
              u.photo_file_id AS avatar_url,
              u.email
         FROM team_members tm
         LEFT JOIN users u ON u.id::text = tm.user_id
        WHERE tm.user_id = $1 AND tm.is_active = true
        LIMIT 1`,
      [userId]
    );
    if (!rows[0]) return res.status(403).json({ success: false, error: 'NO_TEAM_ROLE' });
    return res.json(rows[0]);
  } catch (err) {
    logger.error('GET /api/team/me', { error: err.message });
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/team/members
 * List all team members.  Admin only.  Optional ?role= filter.
 */
router.get('/members', requireTeamAdmin, async (req, res) => {
  try {
    const { role } = req.query;
    const members = await teamService.listMembers(role || undefined);
    return res.json({ success: true, members });
  } catch (err) {
    logger.error('GET /api/team/members', { error: err.message });
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/team/members
 * Assign a role to a user.  Admin only.
 * Body: { userId, role, notes? }
 */
router.post('/members', requireTeamAdmin, async (req, res) => {
  try {
    const assignedBy = String(req.user?.id || req.session?.user?.id);
    const { userId, role, notes } = req.body;

    if (!userId || !role) {
      return res.status(400).json({ success: false, error: 'userId and role are required.' });
    }

    const member = await teamService.assignRole(userId, role, assignedBy, notes);
    return res.status(201).json({ success: true, member });
  } catch (err) {
    logger.error('POST /api/team/members', { error: err.message });
    const status = err.message.startsWith('Invalid role') ? 400 : 500;
    return res.status(status).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/team/members/:uid
 * Soft-remove a team member.  Admin only.
 */
router.delete('/members/:uid', requireTeamAdmin, async (req, res) => {
  try {
    const removed = await teamService.removeRole(req.params.uid);
    if (!removed) {
      return res.status(404).json({ success: false, error: 'Member not found.' });
    }
    return res.json({ success: true, removed });
  } catch (err) {
    logger.error('DELETE /api/team/members/:uid', { error: err.message });
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Group chat
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/team/groups
 * List all group threads the user can see.
 * Active team members see their own role's thread + 'admin' thread.
 * Santino / admins see all threads.
 */
router.get('/groups', async (req, res) => {
  try {
    const userId = String(req.user?.id || req.session?.user?.id);
    const member = await teamService.getMember(userId);
    const isAdmin = userId === SANTINO_USER_ID || (member && member.is_active && member.role === 'admin');

    const { query } = require('../../../config/postgres');

    let threads;
    if (isAdmin) {
      const { rows } = await query('SELECT id, role_slug, name FROM team_group_threads ORDER BY name');
      threads = rows;
    } else if (member && member.is_active) {
      const { rows } = await query(
        `SELECT id, role_slug, name FROM team_group_threads WHERE role_slug = $1 OR role_slug = 'admin' ORDER BY name`,
        [member.role]
      );
      threads = rows;
    } else {
      threads = [];
    }

    return res.json({ success: true, threads });
  } catch (err) {
    logger.error('GET /api/team/groups', { error: err.message });
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/team/groups/:slug/messages
 * Paginated messages for a group thread.
 * Query: ?limit=50&before=<ISO timestamp>
 */
router.get('/groups/:slug/messages', async (req, res) => {
  try {
    const thread = await teamService.getGroupThread(req.params.slug);
    if (!thread) {
      return res.status(404).json({ success: false, error: 'Thread not found.' });
    }

    const { limit, before } = req.query;
    const messages = await teamService.getGroupMessages(thread.id, limit, before);
    return res.json({ success: true, thread, messages });
  } catch (err) {
    logger.error('GET /api/team/groups/:slug/messages', { error: err.message });
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/team/groups/:slug/messages
 * Post a message to a group thread.
 * Body: { content, mediaUrl? }
 */
router.post('/groups/:slug/messages', async (req, res) => {
  try {
    const senderId = String(req.user?.id || req.session?.user?.id);
    const { content, mediaUrl } = req.body;

    if (!content || !String(content).trim()) {
      return res.status(400).json({ success: false, error: 'content is required.' });
    }

    const thread = await teamService.getGroupThread(req.params.slug);
    if (!thread) {
      return res.status(404).json({ success: false, error: 'Thread not found.' });
    }

    const message = await teamService.postGroupMessage(thread.id, senderId, content, mediaUrl);
    return res.status(201).json({ success: true, message });
  } catch (err) {
    logger.error('POST /api/team/groups/:slug/messages', { error: err.message });
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Approvals
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/team/approvals
 * List approvals.  Admin only.  Optional ?status= (pending/approved/rejected).
 */
router.get('/approvals', requireTeamAdmin, async (req, res) => {
  try {
    const status = req.query.status || 'pending';
    const approvals = await teamService.getApprovals(status);
    return res.json({ success: true, approvals });
  } catch (err) {
    logger.error('GET /api/team/approvals', { error: err.message });
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/team/approvals
 * Submit a new approval request.
 * Body: { type, payload }
 */
router.post('/approvals', async (req, res) => {
  try {
    const submittedBy = String(req.user?.id || req.session?.user?.id);
    const { type, payload } = req.body;

    if (!type || !payload) {
      return res.status(400).json({ success: false, error: 'type and payload are required.' });
    }

    const approval = await teamService.submitApproval(type, payload, submittedBy);
    return res.status(201).json({ success: true, approval });
  } catch (err) {
    logger.error('POST /api/team/approvals', { error: err.message });
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PATCH /api/team/approvals/:id
 * Review an approval (approve or reject).  Admin only.
 * Body: { status, note? }
 */
router.patch('/approvals/:id', requireTeamAdmin, async (req, res) => {
  try {
    const reviewedBy = String(req.user?.id || req.session?.user?.id);
    const { status, note } = req.body;

    if (!status) {
      return res.status(400).json({ success: false, error: 'status is required.' });
    }

    const approval = await teamService.reviewApproval(req.params.id, status, reviewedBy, note);
    if (!approval) {
      return res.status(404).json({ success: false, error: 'Approval not found.' });
    }
    return res.json({ success: true, approval });
  } catch (err) {
    logger.error('PATCH /api/team/approvals/:id', { error: err.message });
    const statusCode = err.message.startsWith('Invalid review') ? 400 : 500;
    return res.status(statusCode).json({ success: false, error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// AI Agent
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/team/agent
 * Run one conversational turn for the caller's role-based AI agent.
 * Body: { messages: [...], role? }
 *
 * If `role` is not provided, it is inferred from the caller's team_members row.
 * The messages array must follow the Anthropic messages format.
 */
router.post('/agent', async (req, res) => {
  try {
    const userId = String(req.user?.id || req.session?.user?.id);
    let { messages, role } = req.body;

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ success: false, error: 'messages array is required.' });
    }

    // Infer role from team membership if not explicitly provided
    if (!role) {
      const member = await teamService.getMember(userId);
      if (!member || !member.is_active) {
        return res.status(403).json({ success: false, error: 'You are not an active team member.' });
      }
      role = member.role;
    }

    const result = await teamAgentService.runAgentTurn(role, messages, userId);
    return res.json({ success: true, ...result });
  } catch (err) {
    logger.error('POST /api/team/agent', { error: err.message });
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Direct Messages (team-only, isolated from main-app direct_messages)
// ─────────────────────────────────────────────────────────────────────────────

// All DM routes require the caller to be an active team member
async function requireTeamMember(req, res, next) {
  try {
    const userId = String(req.user?.id || req.session?.user?.id);
    const member = await teamService.getMember(userId);
    if (!member || !member.is_active) {
      return res.status(403).json({ success: false, error: 'Active team membership required.' });
    }
    return next();
  } catch (err) {
    logger.error('requireTeamMember error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Internal error' });
  }
}

router.get('/dm/threads', requireTeamMember, async (req, res) => {
  try {
    const userId = String(req.user?.id || req.session?.user?.id);
    const threads = await teamDmService.listThreads(userId);
    return res.json({ success: true, threads });
  } catch (err) {
    logger.error('GET /api/team/dm/threads', { error: err.message });
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/dm/:otherUserId', requireTeamMember, async (req, res) => {
  try {
    const userId = String(req.user?.id || req.session?.user?.id);
    const { thread_id, messages } = await teamDmService.getMessages(userId, req.params.otherUserId);
    return res.json({ success: true, thread_id, messages });
  } catch (err) {
    const code = err.statusCode || 500;
    if (code === 500) logger.error('GET /api/team/dm/:otherUserId', { error: err.message });
    return res.status(code).json({ success: false, error: err.message });
  }
});

router.post('/dm/:otherUserId', requireTeamMember, async (req, res) => {
  try {
    const userId = String(req.user?.id || req.session?.user?.id);
    const message = await teamDmService.postMessage(userId, req.params.otherUserId, req.body?.content);
    return res.status(201).json({ success: true, message });
  } catch (err) {
    const code = err.statusCode || 500;
    if (code === 500) logger.error('POST /api/team/dm/:otherUserId', { error: err.message });
    return res.status(code).json({ success: false, error: err.message });
  }
});

module.exports = router;
