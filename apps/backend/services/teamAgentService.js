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
  creator:   'You are a content coach for PNPtv creators. Help them understand their stats, plan content, and grow their audience.',
  debugger:  'You are a dev assistant for PNPtv. Help diagnose errors, write GitHub issues, and triage bugs.',
  marketing: 'You are a marketing strategist for PNPtv. Help plan campaigns, draft copy, and analyze metrics.',
  cs:        'You are a PNPtv customer support agent. Help resolve user issues with empathy and speed.',
  social:    'You are a social media specialist for PNPtv. Draft posts, review content, and analyze engagement.',
  community: 'You are a PNPtv community guide. Help community members find features and get involved.',
  admin:     'You are Santino\'s executive assistant for PNPtv. You have full platform context.',
};

// ─── Tool definitions ─────────────────────────────────────────────────────────

/** Tools available to every role */
const COMMON_TOOLS = [
  {
    name: 'send_dm_to_santino',
    description: 'Send a direct message to Santino (platform admin, user_id 8599671840).',
    input_schema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Message text to send to Santino.' },
      },
      required: ['message'],
    },
  },
  {
    name: 'post_to_group',
    description: 'Post a message to a team group thread identified by role_slug.',
    input_schema: {
      type: 'object',
      properties: {
        role_slug: { type: 'string', description: 'Role slug for the group thread (e.g. "marketing").' },
        message:   { type: 'string', description: 'Message to post to the group thread.' },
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
      description: 'Create a GitHub issue in the PNPtv repository.',
      input_schema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Issue title.' },
          body:  { type: 'string', description: 'Issue body (markdown).' },
        },
        required: ['title', 'body'],
      },
    },
    {
      name: 'post_slack_message',
      description: 'Post a message to a Slack channel.',
      input_schema: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: 'Slack channel ID or name.' },
          text:    { type: 'string', description: 'Message text.' },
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
          copy_en:   { type: 'string', description: 'English copy.' },
          copy_es:   { type: 'string', description: 'Spanish copy.' },
          media_url: { type: 'string', description: 'Optional hero image URL.' },
        },
        required: ['copy_en', 'copy_es'],
      },
    },
    {
      name: 'get_subscriber_stats',
      description: 'Retrieve current subscriber and member statistics.',
      input_schema: { type: 'object', properties: {}, required: [] },
    },
  ],

  cs: [
    {
      name: 'search_user',
      description: 'Search for a platform user by username, email, or user ID.',
      input_schema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search term (username / email / numeric user_id).' },
        },
        required: ['query'],
      },
    },
    {
      name: 'get_user_dms',
      description: 'Retrieve recent DMs for a user.',
      input_schema: {
        type: 'object',
        properties: {
          userId: { type: 'string', description: 'The platform user_id to look up.' },
        },
        required: ['userId'],
      },
    },
    {
      name: 'reply_dm_as_pnptv',
      description: 'Send a DM reply to a user on behalf of PNPtv support.',
      input_schema: {
        type: 'object',
        properties: {
          recipientId: { type: 'string', description: 'Recipient user_id.' },
          message:     { type: 'string', description: 'Message text.' },
        },
        required: ['recipientId', 'message'],
      },
    },
  ],

  social: [
    {
      name: 'submit_x_post_draft',
      description: 'Submit a draft X (Twitter) post for admin approval.',
      input_schema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Post text (max 280 chars).' },
        },
        required: ['text'],
      },
    },
    {
      name: 'list_library_videos',
      description: 'List videos from the social media content library.',
      input_schema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Max number of videos to return (default 10).' },
        },
        required: [],
      },
    },
  ],

  creator: [
    {
      name: 'get_my_stats',
      description: 'Get content and earnings stats for the requesting creator.',
      input_schema: {
        type: 'object',
        properties: {
          userId: { type: 'string', description: 'Creator user_id.' },
        },
        required: ['userId'],
      },
    },
    {
      name: 'list_my_content',
      description: 'List content (posts/videos) owned by the requesting creator.',
      input_schema: {
        type: 'object',
        properties: {
          userId: { type: 'string', description: 'Creator user_id.' },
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
      `SELECT id, username, display_name, email, subscription_tier, is_active
         FROM users
        WHERE (LOWER(username) LIKE LOWER($1)
               OR LOWER(email) = LOWER($2)
               OR id = $3)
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
    model:      'claude-sonnet-4-6',
    max_tokens: 1024,
    system:     systemPrompt,
    tools,
    messages,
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
