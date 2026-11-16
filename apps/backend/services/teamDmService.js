/**
 * teamDmService.js
 * ────────────────
 * Direct messages between active team_members only.
 * Fully isolated from the main app's `direct_messages` table.
 *
 * Uses `query` from `../config/postgres` per CLAUDE.md rules for services/.
 */

'use strict';

const { query } = require('../config/postgres');

const DISPLAY_NAME = `COALESCE(NULLIF(TRIM(u.first_name || ' ' || COALESCE(u.last_name, '')), ''), u.username, 'Member')`;

function orderUsers(a, b) {
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? [sa, sb] : [sb, sa];
}

async function bothAreActiveTeam(userId, otherUserId) {
  const { rows } = await query(
    `SELECT user_id FROM team_members
      WHERE is_active = true AND user_id = ANY($1::text[])`,
    [[String(userId), String(otherUserId)]]
  );
  return rows.length === 2;
}

async function getOrCreateThread(userId, otherUserId) {
  if (String(userId) === String(otherUserId)) {
    const err = new Error('Cannot DM yourself.');
    err.statusCode = 400;
    throw err;
  }
  if (!(await bothAreActiveTeam(userId, otherUserId))) {
    const err = new Error('Both users must be active team members.');
    err.statusCode = 403;
    throw err;
  }
  const [a, b] = orderUsers(userId, otherUserId);
  const { rows } = await query(
    `INSERT INTO team_dm_threads (user_a, user_b)
         VALUES ($1, $2)
    ON CONFLICT (user_a, user_b) DO UPDATE SET last_message_at = team_dm_threads.last_message_at
      RETURNING id, user_a, user_b, created_at, last_message_at`,
    [a, b]
  );
  return rows[0];
}

async function listThreads(userId) {
  const { rows } = await query(
    `SELECT
       CASE WHEN t.user_a = $1 THEN t.user_b ELSE t.user_a END AS id,
       CASE WHEN t.user_a = $1 THEN t.user_b ELSE t.user_a END AS other_user_id,
       ${DISPLAY_NAME} AS other_user_name,
       u.photo_file_id AS other_user_avatar,
       tm.role AS other_user_role,
       t.last_message_at,
       (SELECT content FROM team_dm_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC LIMIT 1) AS last_message,
       (SELECT COUNT(*)::int FROM team_dm_messages m
          WHERE m.thread_id = t.id AND m.sender_id <> $1 AND m.read_at IS NULL) AS unread_count
     FROM team_dm_threads t
     JOIN users u ON u.id = CASE WHEN t.user_a = $1 THEN t.user_b ELSE t.user_a END
     JOIN team_members tm ON tm.user_id = u.id AND tm.is_active = true
    WHERE t.user_a = $1 OR t.user_b = $1
    ORDER BY t.last_message_at DESC`,
    [String(userId)]
  );
  return rows;
}

async function getMessages(userId, otherUserId, limit = 200) {
  const [a, b] = orderUsers(userId, otherUserId);
  const { rows: threadRows } = await query(
    `SELECT id FROM team_dm_threads WHERE user_a = $1 AND user_b = $2 LIMIT 1`,
    [a, b]
  );
  if (!threadRows.length) return { thread_id: null, messages: [] };
  const threadId = threadRows[0].id;

  const { rows } = await query(
    `SELECT
       m.id,
       m.sender_id,
       ${DISPLAY_NAME} AS sender_name,
       u.photo_file_id AS sender_avatar,
       tm.role AS sender_role,
       m.content,
       m.created_at,
       m.read_at
     FROM team_dm_messages m
     JOIN users u ON u.id = m.sender_id
     LEFT JOIN team_members tm ON tm.user_id = m.sender_id AND tm.is_active = true
    WHERE m.thread_id = $1
    ORDER BY m.created_at ASC
    LIMIT $2`,
    [threadId, limit]
  );

  // Mark incoming messages as read
  await query(
    `UPDATE team_dm_messages SET read_at = NOW()
      WHERE thread_id = $1 AND sender_id <> $2 AND read_at IS NULL`,
    [threadId, String(userId)]
  );

  return { thread_id: String(threadId), messages: rows };
}

async function postMessage(senderId, recipientId, content) {
  const text = String(content || '').trim();
  if (!text) {
    const err = new Error('Content required.');
    err.statusCode = 400;
    throw err;
  }
  const thread = await getOrCreateThread(senderId, recipientId);
  const { rows } = await query(
    `WITH inserted AS (
       INSERT INTO team_dm_messages (thread_id, sender_id, content)
            VALUES ($1, $2, $3)
         RETURNING id, thread_id, sender_id, content, created_at, read_at
     ),
     touched AS (
       UPDATE team_dm_threads SET last_message_at = NOW() WHERE id = $1
     )
     SELECT i.id, i.thread_id, i.sender_id, ${DISPLAY_NAME} AS sender_name,
            u.photo_file_id AS sender_avatar, tm.role AS sender_role,
            i.content, i.created_at, i.read_at
       FROM inserted i
       JOIN users u ON u.id = i.sender_id
       LEFT JOIN team_members tm ON tm.user_id = i.sender_id AND tm.is_active = true`,
    [thread.id, String(senderId), text]
  );
  return rows[0];
}

module.exports = {
  getOrCreateThread,
  listThreads,
  getMessages,
  postMessage,
};
