/**
 * teamAgentService.js
 * ───────────────────
 * Claude-powered AI agent per Team Hub role.
 *
 * Each role has a tailored system prompt and a set of tools.
 * `runAgentTurn` runs one conversational turn and returns the assistant reply
 * plus any tool execution results.
 *
 * Tool execution is stubbed for most tools (log + store in team_approvals).
 * `send_dm_to_santino` is fully wired: it inserts into direct_messages.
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

// ─── System prompts ───────────────────────────────────────────────────────────

const SYSTEM_PROMPTS = {
  creator:   'PNPtv content coach. Help creators with stats, content planning, and growth.',
  debugger:  'PNPtv dev assistant. Diagnose errors, write GitHub issues, triage bugs.',
  marketing: 'PNPtv marketing. Plan campaigns, draft copy, analyze metrics.',
  cs:        'PNPtv support agent. Resolve user issues quickly and with empathy.',
  social:    'PNPtv social media. Draft posts, review content, analyze engagement.',
  community: 'PNPtv community guide. Help members find features and get involved.',
  admin:     "Santino's executive assistant for PNPtv. Full platform context.",
};

// ─── Tool definitions ─────────────────────────────────────────────────────────

/** Tools available to every role */
const COMMON_TOOLS = [
  {
    name: 'send_dm_to_santino',
    description: 'Send a DM to Santino (admin).',
    input_schema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
      },
      required: ['message'],
    },
  },
  {
    name: 'post_to_group',
    description: 'Post to a team group thread.',
    input_schema: {
      type: 'object',
      properties: {
        role_slug: { type: 'string' },
        message:   { type: 'string' },
      },
      required: ['role_slug', 'message'],
    },
  },
];

/** Additional tools per role */
const ROLE_TOOLS = {
  debugger: [
    {
      name: 'create_github_issue',
      description: 'Create a GitHub issue.',
      input_schema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          body:  { type: 'string' },
        },
        required: ['title', 'body'],
      },
    },
    {
      name: 'post_slack_message',
      description: 'Post to a Slack channel.',
      input_schema: {
        type: 'object',
        properties: {
          channel: { type: 'string' },
          text:    { type: 'string' },
        },
        required: ['channel', 'text'],
      },
    },
  ],

  marketing: [
    {
      name: 'submit_broadcast_draft',
      description: 'Submit a broadcast draft for admin approval.',
      input_schema: {
        type: 'object',
        properties: {
          copy_en:   { type: 'string' },
          copy_es:   { type: 'string' },
          media_url: { type: 'string' },
        },
        required: ['copy_en', 'copy_es'],
      },
    },
    {
      name: 'get_subscriber_stats',
      description: 'Get current subscriber/member counts.',
      input_schema: { type: 'object', properties: {} },
    },
  ],

  cs: [
    {
      name: 'search_user',
      description: 'Search user by username, email, or ID.',
      input_schema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
        },
        required: ['query'],
      },
    },
    {
      name: 'get_user_dms',
      description: 'Get recent DMs for a user.',
      input_schema: {
        type: 'object',
        properties: {
          userId: { type: 'string' },
        },
        required: ['userId'],
      },
    },
    {
      name: 'reply_dm_as_pnptv',
      description: 'Queue a DM reply to a user (requires admin approval).',
      input_schema: {
        type: 'object',
        properties: {
          recipientId: { type: 'string' },
          message:     { type: 'string' },
        },
        required: ['recipientId', 'message'],
      },
    },
  ],

  social: [
    {
      name: 'submit_x_post_draft',
      description: 'Submit an X/Twitter post draft for admin approval.',
      input_schema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
        },
        required: ['text'],
      },
    },
    {
      name: 'list_library_videos',
      description: 'List videos from the social content library.',
      input_schema: {
        type: 'object',
        properties: {
          limit: { type: 'number' },
        },
      },
    },
  ],

  creator: [
    {
      name: 'get_my_stats',
      description: 'Get content and earnings stats for this creator.',
      input_schema: {
        type: 'object',
        properties: {
          userId: { type: 'string' },
        },
        required: ['userId'],
      },
    },
    {
      name: 'list_my_content',
      description: 'List this creator\'s posts/videos.',
      input_schema: {
        type: 'object',
        properties: {
          userId: { type: 'string' },
        },
        required: ['userId'],
      },
    },
  ],
};

function getToolsForRole(role) {
  const extra = ROLE_TOOLS[role] || [];
  return [...COMMON_TOOLS, ...extra];
}

// ─── Tool executors ───────────────────────────────────────────────────────────

/**
 * Execute a tool call and return a plain-object result.
 * Most tools are stubs (log + optionally store in team_approvals).
 * `send_dm_to_santino` and `post_to_group` are fully wired.
 */
async function executeTool(toolName, toolInput, callerUserId) {
  logger.info('teamAgentService.executeTool', { toolName, callerUserId });

  // ── Fully wired ──────────────────────────────────────────────────────────

  if (toolName === 'send_dm_to_santino') {
    const { message } = toolInput;
    // Determine sort order for dm_threads (smaller id = user_a)
    const a = String(callerUserId) < SANTINO_USER_ID ? String(callerUserId) : SANTINO_USER_ID;
    const b = String(callerUserId) < SANTINO_USER_ID ? SANTINO_USER_ID : String(callerUserId);

    const { rows } = await query(
      `INSERT INTO direct_messages (sender_id, recipient_id, content, message_type)
            VALUES ($1, $2, $3, 'text')
       RETURNING id`,
      [String(callerUserId), SANTINO_USER_ID, message]
    );

    // Update or create the dm_threads row
    await query(
      `INSERT INTO dm_threads (user_a, user_b, last_message_at, last_message, last_message_id,
                               unread_for_a, unread_for_b)
            VALUES ($1, $2, NOW(), $3, $4, $5, $6)
       ON CONFLICT (user_a, user_b) DO UPDATE
         SET last_message_at = NOW(),
             last_message    = EXCLUDED.last_message,
             last_message_id = EXCLUDED.last_message_id,
             unread_for_a = CASE WHEN dm_threads.user_a = $7 THEN 0 ELSE dm_threads.unread_for_a + 1 END,
             unread_for_b = CASE WHEN dm_threads.user_b = $7 THEN 0 ELSE dm_threads.unread_for_b + 1 END`,
      [a, b, message.slice(0, 100), rows[0].id,
       String(callerUserId) === a ? 0 : 1,
       String(callerUserId) === b ? 0 : 1,
       String(callerUserId)]
    );

    return { ok: true, messageId: rows[0].id };
  }

  if (toolName === 'post_to_group') {
    const { role_slug, message } = toolInput;
    const thread = await teamService.getGroupThread(role_slug);
    if (!thread) {
      return { ok: false, error: `No group thread found for role_slug '${role_slug}'` };
    }
    const msg = await teamService.postGroupMessage(thread.id, callerUserId, message);
    return { ok: true, messageId: msg.id, threadId: thread.id };
  }

  // ── Stub tools — stored as pending approvals where it makes sense ────────

  if (toolName === 'submit_broadcast_draft') {
    const { copy_en, copy_es, media_url } = toolInput;
    const approval = await teamService.submitApproval(
      'broadcast_draft',
      { copy_en, copy_es, media_url: media_url || null },
      callerUserId
    );
    return { ok: true, approvalId: approval.id, status: 'pending' };
  }

  if (toolName === 'submit_x_post_draft') {
    const approval = await teamService.submitApproval(
      'x_post_draft',
      { text: toolInput.text },
      callerUserId
    );
    return { ok: true, approvalId: approval.id, status: 'pending' };
  }

  if (toolName === 'create_github_issue') {
    const approval = await teamService.submitApproval(
      'github_issue',
      { title: toolInput.title, body: toolInput.body },
      callerUserId
    );
    return { ok: true, approvalId: approval.id, note: 'GitHub issue queued for admin review before creation.' };
  }

  if (toolName === 'post_slack_message') {
    logger.info('teamAgentService stub: post_slack_message', { channel: toolInput.channel, callerUserId });
    return { ok: true, note: 'Slack message stub — wired in next sprint.' };
  }

  if (toolName === 'get_subscriber_stats') {
    // Lightweight stub — real metrics query to follow
    const { rows } = await query(
      `SELECT
         COUNT(*) FILTER (WHERE subscription_tier = 'prime') AS prime_count,
         COUNT(*) FILTER (WHERE subscription_tier = 'basic') AS basic_count,
         COUNT(*) AS total_users
       FROM users
       WHERE is_active = true AND is_deleted = false`
    );
    return { ok: true, stats: rows[0] };
  }

  if (toolName === 'search_user') {
    const term = String(toolInput.query || '').trim();
    const { rows } = await query(
      `SELECT id, username,
              COALESCE(NULLIF(TRIM(first_name || ' ' || COALESCE(last_name, '')), ''), username) AS display_name,
              email, subscription_status, is_active
         FROM users
        WHERE (LOWER(username) LIKE LOWER($1)
               OR LOWER(email) = LOWER($2)
               OR id::text = $3)
          AND is_deleted = false
        LIMIT 5`,
      [`%${term}%`, term, /^\d+$/.test(term) ? term : '0']
    );
    return { ok: true, users: rows };
  }

  if (toolName === 'get_user_dms') {
    const { rows } = await query(
      `SELECT id, sender_id, recipient_id, content, created_at
         FROM direct_messages
        WHERE (sender_id = $1 OR recipient_id = $1)
          AND is_deleted = false
        ORDER BY created_at DESC
        LIMIT 20`,
      [String(toolInput.userId)]
    );
    return { ok: true, messages: rows };
  }

  if (toolName === 'reply_dm_as_pnptv') {
    // Send from a "pnptv_support" virtual sender — use Santino's id as the platform voice
    const { recipientId, message } = toolInput;
    const approval = await teamService.submitApproval(
      'cs_dm_reply',
      { recipientId, message, agentCalledBy: callerUserId },
      callerUserId
    );
    return { ok: true, approvalId: approval.id, note: 'DM reply queued for admin approval before sending.' };
  }

  if (toolName === 'list_library_videos') {
    const libPath = '/opt/pnptvapp/content/social-library.json';
    try {
      const lib = require(libPath);
      const videos = Array.isArray(lib) ? lib : (lib.videos || []);
      const lim = Math.min(Number(toolInput.limit) || 10, 50);
      return { ok: true, videos: videos.slice(0, lim) };
    } catch {
      return { ok: true, videos: [], note: 'Social library not found or empty.' };
    }
  }

  if (toolName === 'get_my_stats') {
    const { rows } = await query(
      `SELECT
         COUNT(*)                     AS total_posts,
         COUNT(*) FILTER (WHERE tier = 'exclusive') AS exclusive_posts
       FROM posts
       WHERE author_id = $1 AND is_deleted = false`,
      [String(toolInput.userId)]
    );
    return { ok: true, stats: rows[0] };
  }

  if (toolName === 'list_my_content') {
    const { rows } = await query(
      `SELECT id, title, tier, media_type, created_at, view_count
         FROM posts
        WHERE author_id = $1 AND is_deleted = false
        ORDER BY created_at DESC
        LIMIT 20`,
      [String(toolInput.userId)]
    );
    return { ok: true, content: rows };
  }

  // Unknown tool — return a stub response
  logger.warn('teamAgentService: unhandled tool', { toolName });
  return { ok: false, error: `Tool '${toolName}' is not yet implemented.` };
}

// ─── Main agent runner ────────────────────────────────────────────────────────

// Keep only the most recent N messages to cap input token growth.
// Must start with a 'user' message — if trimming lands on 'assistant', drop one more.
const HISTORY_LIMIT = 10;
function trimHistory(messages) {
  const trimmed = messages.length > HISTORY_LIMIT
    ? messages.slice(-HISTORY_LIMIT)
    : messages;
  const sliced = trimmed[0]?.role === 'assistant' ? trimmed.slice(1) : trimmed;
  // Strip UI-only fields — Anthropic only accepts { role, content }
  return sliced.map(({ role, content }) => ({ role, content }));
}

/**
 * Run one conversational turn for a role-based agent.
 *
 * @param {string}   role      - One of VALID_ROLES
 * @param {object[]} messages  - Anthropic-format messages array
 * @param {string}   userId    - The team member's user_id (tool execution context)
 * @returns {{ reply: string, toolResults: object[] }}
 */
async function runAgentTurn(role, messages, userId) {
  const systemPrompt = SYSTEM_PROMPTS[role] || SYSTEM_PROMPTS.community;
  const tools = getToolsForRole(role);

  const response = await client.messages.create({
    model:      'claude-haiku-4-5-20251001',
    max_tokens: 512,
    system:     systemPrompt,
    tools,
    messages:   trimHistory(messages),
  });

  const toolResults = [];
  let reply = '';

  for (const block of response.content) {
    if (block.type === 'text') {
      reply += block.text;
    } else if (block.type === 'tool_use') {
      const result = await executeTool(block.name, block.input, userId);
      toolResults.push({
        toolName:  block.name,
        toolUseId: block.id,
        input:     block.input,
        result,
      });
    }
  }

  return { reply, toolResults };
}

module.exports = { runAgentTurn };
