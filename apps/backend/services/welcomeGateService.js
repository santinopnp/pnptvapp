const { query } = require('../config/postgres');
const logger = require('../utils/logger');

const WELCOME_POST_ID = 20522;

async function getStatus(userId) {
  const { rows } = await query(
    'SELECT welcome_v1_ack_at FROM users WHERE id = $1',
    [userId],
    { cache: false }
  );
  const u = rows[0];
  if (!u) throw Object.assign(new Error('User not found'), { status: 404 });
  return { needsAck: !u.welcome_v1_ack_at, postId: WELCOME_POST_ID };
}

async function ack(userId) {
  await query(
    'UPDATE users SET welcome_v1_ack_at = COALESCE(welcome_v1_ack_at, NOW()), updated_at = NOW() WHERE id = $1',
    [userId]
  );
  logger.info(`[WelcomeGate] user ${userId} acknowledged welcome v1`);
  return { ok: true };
}

module.exports = { WELCOME_POST_ID, getStatus, ack };
