/**
 * teamAgentService.js
 * ───────────────────
 * Claude-powered AI agent per Team Hub role.
 *
 * Runs a tool-use loop: ask Claude, execute any tool_use blocks, feed the
 * tool_result back, repeat until Claude stops requesting tools or we hit
 * MAX_ITERATIONS. Final text is returned as `reply`.
 *
 * Caller identity (name, role, id, email) is baked into the system prompt so
 * the agent treats Santino as *the* founder, not a third party to DM.
 *
 * Uses `../config/postgres` per CLAUDE.md rules for services/.
 */

'use strict';

const Anthropic = require('@anthropic-ai/sdk');
const { query } = require('../config/postgres');
const teamService = require('./teamService');
const logger = require('../utils/logger');

const SANTINO_USER_ID = '8599671840';
const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ─── Caller resolution ────────────────────────────────────────────────────────

async function getCallerContext(userId) {
  const { rows } = await query(
    `SELECT u.id, u.username, u.email,
            COALESCE(NULLIF(TRIM(u.first_name || ' ' || COALESCE(u.last_name, '')), ''), u.username, 'Member') AS display_name,
            tm.role AS team_role
       FROM users u
       LEFT JOIN team_members tm ON tm.user_id = u.id AND tm.is_active = true
      WHERE u.id = $1
      LIMIT 1`,
    [String(userId)]
  );
  const row = rows[0] || { id: String(userId), display_name: 'Member' };
  row.is_santino = String(row.id) === SANTINO_USER_ID;
  return row;
}

// ─── System prompts (base) ───────────────────────────────────────────────────

const BASE_PROMPTS = {
  admin:     'You are the executive assistant for the PNPtv founder. Full platform read access. Answer questions directly with real data — never offer to "DM Santino" or "post to a team group" to ask someone else, because the person talking to you IS a top team member.',
  creator:   'You are a PNPtv content coach. Help creators with stats, content planning, and growth.',
  debugger:  'You are a PNPtv dev assistant. Diagnose errors, write GitHub issues, triage bugs.',
  marketing: 'You are PNPtv marketing. Plan campaigns, draft copy, analyze metrics.',
  cs:        'You are a PNPtv support agent. Resolve user issues quickly and with empathy.',
  social:    'You are PNPtv social media. Draft posts, review content, analyze engagement.',
  community: 'You are a PNPtv community guide. Help members find features and get involved.',
};

function buildSystemPrompt(role, caller) {
  const base = BASE_PROMPTS[role] || BASE_PROMPTS.community;
  const identity = caller.is_santino
    ? `You are talking to Santino (Carlos Jimenez Manrique) — the founder and owner of PNPtv. He has final authority on everything. Answer directly, no deflection, no "ask Santino" fallbacks. Use tools to pull real data.`
    : `You are talking to ${caller.display_name} (team role: ${caller.team_role || role}, user_id: ${caller.id}).`;
  return `${base}\n\n${identity}\n\nToday is ${new Date().toISOString().slice(0, 10)}. All timestamps are UTC unless otherwise noted. When you use a data tool, summarize the result in a clear sentence — don't just dump JSON at the user.`;
}

// ─── Tool definitions ─────────────────────────────────────────────────────────

const COMMON_TOOLS = [
  {
    name: 'send_dm_to_user',
    description: 'Send a team DM to another team member. Do NOT use this to "ask Santino about X" if the caller IS Santino — just answer the question with data tools.',
    input_schema: {
      type: 'object',
      properties: { recipient_id: { type: 'string' }, message: { type: 'string' } },
      required: ['recipient_id', 'message'],
    },
  },
  {
    name: 'post_to_group',
    description: 'Post to a team group thread (creators, debuggers, marketing, cs, social, community, admin).',
    input_schema: {
      type: 'object',
      properties: { role_slug: { type: 'string' }, message: { type: 'string' } },
      required: ['role_slug', 'message'],
    },
  },
];

const DATA_TOOLS = [
  {
    name: 'get_signups',
    description: 'Count new user signups over a time window.',
    input_schema: {
      type: 'object',
      properties: {
        window: {
          type: 'string',
          enum: ['today', 'yesterday', 'last_7_days', 'last_30_days', 'this_month'],
          description: 'Which time window to count. "today" = since UTC midnight.',
        },
      },
      required: ['window'],
    },
  },
  {
    name: 'get_revenue',
    description: 'Sum revenue (USD) over a time window from the payments table (status=confirmed).',
    input_schema: {
      type: 'object',
      properties: {
        window: { type: 'string', enum: ['today', 'yesterday', 'last_7_days', 'last_30_days', 'this_month', 'all_time'] },
      },
      required: ['window'],
    },
  },
  {
    name: 'count_users',
    description: 'Total active users and breakdown by subscription status (prime vs basic vs free).',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'active_now',
    description: 'How many users are online right now (seen in the last 5 minutes).',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'recent_payments',
    description: 'List the most recent payment attempts.',
    input_schema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max rows to return (default 10, max 50).' },
        status: { type: 'string', enum: ['confirmed', 'pending', 'failed', 'any'], description: 'Filter by status (default any).' },
      },
    },
  },
  {
    name: 'search_user',
    description: 'Find a user by username, email, or id. Returns up to 5 matches.',
    input_schema: {
      type: 'object',
      properties: { q: { type: 'string' } },
      required: ['q'],
    },
  },
  {
    name: 'pending_approvals_count',
    description: 'Count approvals currently in pending state, by type.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'recent_signups',
    description: 'Show the latest N user signups with email/username/when.',
    input_schema: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'Max rows (default 10, max 50).' } },
    },
  },
  {
    name: 'top_spenders',
    description: 'Top paying users by total confirmed revenue, all-time.',
    input_schema: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'Max rows (default 10, max 50).' } },
    },
  },
];

const ROLE_TOOLS = {
  admin: DATA_TOOLS,
  marketing: [
    ...DATA_TOOLS.filter((t) => ['get_signups', 'get_revenue', 'count_users', 'recent_signups'].includes(t.name)),
    {
      name: 'submit_broadcast_draft',
      description: 'Submit a broadcast draft for admin approval.',
      input_schema: {
        type: 'object',
        properties: { copy_en: { type: 'string' }, copy_es: { type: 'string' }, media_url: { type: 'string' } },
        required: ['copy_en', 'copy_es'],
      },
    },
  ],
  cs: [
    DATA_TOOLS.find((t) => t.name === 'search_user'),
    {
      name: 'get_user_dms',
      description: 'Recent DMs for a user (admin DM table, not team DM).',
      input_schema: {
        type: 'object',
        properties: { userId: { type: 'string' } },
        required: ['userId'],
      },
    },
  ],
  debugger: [
    {
      name: 'create_github_issue',
      description: 'Create a GitHub issue (queued for admin review).',
      input_schema: {
        type: 'object',
        properties: { title: { type: 'string' }, body: { type: 'string' } },
        required: ['title', 'body'],
      },
    },
  ],
  social: [
    {
      name: 'submit_x_post_draft',
      description: 'Submit an X/Twitter post draft for admin approval.',
      input_schema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
    },
    {
      name: 'list_library_videos',
      description: 'List videos from the social content library.',
      input_schema: { type: 'object', properties: { limit: { type: 'number' } } },
    },
  ],
  creator: [
    {
      name: 'get_my_stats',
      description: 'Content and earnings stats for this creator.',
      input_schema: {
        type: 'object',
        properties: { userId: { type: 'string' } },
        required: ['userId'],
      },
    },
  ],
};

function getToolsForRole(role) {
  const extra = ROLE_TOOLS[role] || [];
  return [...COMMON_TOOLS, ...extra];
}

// ─── Window → SQL fragment ────────────────────────────────────────────────────

const WINDOW_SQL = {
  today:        `created_at >= date_trunc('day', NOW())`,
  yesterday:    `created_at >= date_trunc('day', NOW()) - INTERVAL '1 day' AND created_at < date_trunc('day', NOW())`,
  last_7_days:  `created_at >= NOW() - INTERVAL '7 days'`,
  last_30_days: `created_at >= NOW() - INTERVAL '30 days'`,
  this_month:   `created_at >= date_trunc('month', NOW())`,
  all_time:     `TRUE`,
};

// ─── Tool executors ───────────────────────────────────────────────────────────

async function executeTool(toolName, toolInput, caller) {
  logger.info('teamAgentService.executeTool', { toolName, callerId: caller.id });

  try {
    if (toolName === 'send_dm_to_user') {
      const teamDmService = require('./teamDmService');
      const msg = await teamDmService.postMessage(caller.id, toolInput.recipient_id, toolInput.message);
      return { ok: true, messageId: msg.id };
    }

    if (toolName === 'post_to_group') {
      const thread = await teamService.getGroupThread(toolInput.role_slug);
      if (!thread) return { ok: false, error: `No group thread '${toolInput.role_slug}'` };
      const msg = await teamService.postGroupMessage(thread.id, caller.id, toolInput.message);
      return { ok: true, messageId: msg.id };
    }

    if (toolName === 'get_signups') {
      const where = WINDOW_SQL[toolInput.window];
      if (!where) return { ok: false, error: `Unknown window: ${toolInput.window}` };
      const { rows } = await query(
        `SELECT COUNT(*)::int AS count FROM users WHERE is_deleted = false AND ${where}`
      );
      return { ok: true, window: toolInput.window, signups: rows[0].count };
    }

    if (toolName === 'get_revenue') {
      const where = WINDOW_SQL[toolInput.window];
      if (!where) return { ok: false, error: `Unknown window: ${toolInput.window}` };
      const { rows } = await query(
        `SELECT
           COALESCE(SUM(amount), 0)::numeric(12,2) AS total_usd,
           COUNT(*)::int AS tx_count
         FROM payments
         WHERE status = 'confirmed' AND ${where}`
      );
      return { ok: true, window: toolInput.window, total_usd: Number(rows[0].total_usd), tx_count: rows[0].tx_count };
    }

    if (toolName === 'count_users') {
      const { rows } = await query(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE subscription_status = 'active' AND tier = 'PRIME')::int AS prime,
           COUNT(*) FILTER (WHERE subscription_status = 'active' AND tier = 'member')::int AS member,
           COUNT(*) FILTER (WHERE subscription_status = 'free')::int AS free,
           COUNT(*) FILTER (WHERE subscription_status = 'churned')::int AS churned
         FROM users
         WHERE is_deleted = false`
      );
      return { ok: true, ...rows[0] };
    }

    if (toolName === 'active_now') {
      const { rows } = await query(
        `SELECT COUNT(*)::int AS online FROM users
          WHERE is_deleted = false AND last_active > NOW() - INTERVAL '5 minutes'`
      );
      return { ok: true, online: rows[0].online };
    }

    if (toolName === 'recent_payments') {
      const lim = Math.min(Math.max(Number(toolInput.limit) || 10, 1), 50);
      const statusFilter = toolInput.status && toolInput.status !== 'any' ? `AND status = $2` : '';
      const params = [lim];
      if (statusFilter) params.push(toolInput.status);
      const { rows } = await query(
        `SELECT id, user_id, amount, status, provider, created_at
           FROM payments
          WHERE 1=1 ${statusFilter}
          ORDER BY created_at DESC
          LIMIT $1`,
        params
      );
      return { ok: true, payments: rows };
    }

    if (toolName === 'search_user') {
      const term = String(toolInput.q || '').trim();
      if (!term) return { ok: false, error: 'Empty query' };
      const { rows } = await query(
        `SELECT id, username, email, subscription_status, tier, created_at,
                COALESCE(NULLIF(TRIM(first_name || ' ' || COALESCE(last_name, '')), ''), username) AS display_name
           FROM users
          WHERE (LOWER(username) LIKE LOWER($1)
                 OR LOWER(email) = LOWER($2)
                 OR id::text = $3)
            AND is_deleted = false
          LIMIT 5`,
        [`%${term}%`, term, /^[0-9a-f-]+$/.test(term) ? term : '0']
      );
      return { ok: true, users: rows };
    }

    if (toolName === 'pending_approvals_count') {
      const { rows } = await query(
        `SELECT type, COUNT(*)::int AS count
           FROM team_approvals
          WHERE status = 'pending'
          GROUP BY type
          ORDER BY count DESC`
      );
      return { ok: true, pending: rows };
    }

    if (toolName === 'recent_signups') {
      const lim = Math.min(Math.max(Number(toolInput.limit) || 10, 1), 50);
      const { rows } = await query(
        `SELECT id, username, email,
                COALESCE(NULLIF(TRIM(first_name || ' ' || COALESCE(last_name, '')), ''), username) AS display_name,
                created_at
           FROM users
          WHERE is_deleted = false
          ORDER BY created_at DESC
          LIMIT $1`,
        [lim]
      );
      return { ok: true, signups: rows };
    }

    if (toolName === 'top_spenders') {
      const lim = Math.min(Math.max(Number(toolInput.limit) || 10, 1), 50);
      const { rows } = await query(
        `SELECT u.id, u.username, u.email,
                COALESCE(NULLIF(TRIM(u.first_name || ' ' || COALESCE(u.last_name, '')), ''), u.username) AS display_name,
                SUM(p.amount)::numeric(12,2) AS total_usd,
                COUNT(p.id)::int AS tx_count
           FROM payments p
           JOIN users u ON u.id::text = p.user_id::text
          WHERE p.status = 'confirmed' AND u.is_deleted = false
          GROUP BY u.id, u.username, u.email, u.first_name, u.last_name
          ORDER BY total_usd DESC
          LIMIT $1`,
        [lim]
      );
      return { ok: true, top: rows };
    }

    // Delegated to approvals table for review
    if (toolName === 'submit_broadcast_draft') {
      const ap = await teamService.submitApproval('broadcast_draft', toolInput, caller.id);
      return { ok: true, approvalId: ap.id, status: 'pending' };
    }
    if (toolName === 'submit_x_post_draft') {
      const ap = await teamService.submitApproval('x_post_draft', { text: toolInput.text }, caller.id);
      return { ok: true, approvalId: ap.id, status: 'pending' };
    }
    if (toolName === 'create_github_issue') {
      const ap = await teamService.submitApproval('github_issue', toolInput, caller.id);
      return { ok: true, approvalId: ap.id, note: 'GitHub issue queued for admin review.' };
    }

    if (toolName === 'list_library_videos') {
      try {
        const lib = require('/opt/pnptvapp/content/social-library.json');
        const videos = Array.isArray(lib) ? lib : (lib.videos || []);
        const lim = Math.min(Number(toolInput.limit) || 10, 50);
        return { ok: true, videos: videos.slice(0, lim) };
      } catch { return { ok: true, videos: [] }; }
    }

    if (toolName === 'get_user_dms') {
      const { rows } = await query(
        `SELECT id, sender_id, recipient_id, content, created_at
           FROM direct_messages
          WHERE (sender_id = $1 OR recipient_id = $1) AND is_deleted = false
          ORDER BY created_at DESC LIMIT 20`,
        [String(toolInput.userId)]
      );
      return { ok: true, messages: rows };
    }

    if (toolName === 'get_my_stats') {
      const { rows } = await query(
        `SELECT COUNT(*)::int AS total_posts,
                COUNT(*) FILTER (WHERE tier = 'exclusive')::int AS exclusive_posts
           FROM posts WHERE author_id = $1 AND is_deleted = false`,
        [String(toolInput.userId)]
      );
      return { ok: true, stats: rows[0] };
    }

    return { ok: false, error: `Tool '${toolName}' is not implemented.` };
  } catch (err) {
    logger.error('teamAgentService.executeTool error', { toolName, error: err.message });
    return { ok: false, error: err.message };
  }
}

// ─── History & agent loop ─────────────────────────────────────────────────────

const HISTORY_LIMIT = 10;
const MAX_ITERATIONS = 5;
const MODEL = 'claude-haiku-4-5-20251001';
const MAX_TOKENS = 1024;

function trimHistory(messages) {
  const trimmed = messages.length > HISTORY_LIMIT ? messages.slice(-HISTORY_LIMIT) : messages;
  const sliced = trimmed[0]?.role === 'assistant' ? trimmed.slice(1) : trimmed;
  return sliced.map(({ role, content }) => ({ role, content }));
}

async function runAgentTurn(role, messages, userId) {
  const caller = await getCallerContext(userId);
  const system = buildSystemPrompt(role, caller);
  const tools = getToolsForRole(role);

  const working = trimHistory(messages);
  const toolResults = [];

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: MAX_TOKENS,
      system,
      tools,
      messages: working,
    });

    // Collect any tool_use blocks
    const toolUseBlocks = response.content.filter((b) => b.type === 'tool_use');

    // If no tools requested → return final text
    if (toolUseBlocks.length === 0 || response.stop_reason !== 'tool_use') {
      const reply = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
      return { reply, toolResults };
    }

    // Append the assistant turn (full content incl. tool_use) to the convo
    working.push({ role: 'assistant', content: response.content });

    // Execute each tool_use and build a single user turn with all tool_results
    const userToolResults = [];
    for (const block of toolUseBlocks) {
      const result = await executeTool(block.name, block.input, caller);
      toolResults.push({ toolName: block.name, toolUseId: block.id, input: block.input, result });
      userToolResults.push({
        type: 'tool_result',
        tool_use_id: block.id,
        content: JSON.stringify(result),
      });
    }
    working.push({ role: 'user', content: userToolResults });
  }

  logger.warn('teamAgentService: hit MAX_ITERATIONS without a final text reply');
  return { reply: 'I ran out of tool-call iterations. Try narrowing your question.', toolResults };
}

module.exports = { runAgentTurn };
