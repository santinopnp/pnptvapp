'use strict';
/**
 * broadcast-lt100-flash-2h-2026-11-11.js
 * Flash sale DM blast: Lifetime PRIME at $50 for 2 hours.
 * Run in isolated container:
 *   docker run --rm --env-file /opt/pnptvapp/.env.production \
 *     -v /opt/pnptvapp:/app -w /app pnptv-bot:latest \
 *     node apps/backend/scripts/broadcast-lt100-flash-2h-2026-11-11.js
 */

const { Pool } = require('pg');

const BROADCAST_ID = 'lt100-flash-2h-2026-11-11';
const SENDER_ID = '8552451957'; // @pnptv platform account
const FORCE_INCLUDE_IDS = ['8599671840']; // Santino — always gets a copy
const BATCH_SIZE = 200;
const DELAY_MS = 350;

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pool.query(sql, params);

const copy = {
  en: {
    content: `⚡ FLASH SALE — 2 HOURS ONLY\n\nLifetime PRIME just dropped to $50.\nSantino & Lex's full library. Forever.\n\nPrice goes back to $100 when the timer ends.\n\n🔥 CLAIM IT NOW → https://pnptv.app/lifetime100`,
    cta: 'https://pnptv.app/lifetime100',
  },
  es: {
    content: `⚡ OFERTA FLASH — 2 HORAS SOLAMENTE\n\nLifetime PRIME bajó a $50.\nLa biblioteca completa de Santino y Lex. Para siempre.\n\nEl precio vuelve a $100 cuando termine el contador.\n\n🔥 RECLAMALO AHORA → https://pnptv.app/lifetime100`,
    cta: 'https://pnptv.app/lifetime100',
  },
};

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function main() {
  console.log(`[${BROADCAST_ID}] Starting flash sale broadcast...`);

  // Fetch audience: active non-lifetime, non-banned members
  const { rows: users } = await q(`
    SELECT u.id, COALESCE(u.language, 'en') AS lang
    FROM users u
    WHERE u.is_active = true
      AND u.role != 'banned'
      AND u.deleted_at IS NULL
      AND u.id != $1
    ORDER BY u.created_at DESC
  `, [SENDER_ID]);

  // Add force-include IDs at the front
  const forceRows = FORCE_INCLUDE_IDS.map(id => ({ id, lang: 'en' }));
  const allUsers = [...forceRows, ...users.filter(u => !FORCE_INCLUDE_IDS.includes(u.id))];

  console.log(`[${BROADCAST_ID}] Audience: ${allUsers.length} users`);

  let sent = 0, skipped = 0, errors = 0;

  for (let i = 0; i < allUsers.length; i += BATCH_SIZE) {
    const batch = allUsers.slice(i, i + BATCH_SIZE);
    for (const user of batch) {
      try {
        // Dedup check
        const { rows: existing } = await q(`
          SELECT id FROM direct_messages
          WHERE recipient_id = $1
            AND sender_id = $2
            AND meta->>'broadcastId' = $3
          LIMIT 1
        `, [user.id, SENDER_ID, BROADCAST_ID]);
        if (existing.length > 0) { skipped++; continue; }

        const lang = user.lang?.startsWith('es') ? 'es' : 'en';
        const { content } = copy[lang];

        const { rows: [dm] } = await q(`
          INSERT INTO direct_messages (sender_id, recipient_id, content, meta)
          VALUES ($1, $2, $3, $4)
          RETURNING id
        `, [SENDER_ID, user.id, content, JSON.stringify({ broadcastId: BROADCAST_ID, type: 'flash_sale' })]);

        // Upsert dm_thread — user_a < user_b enforced by CHECK constraint
        const userA = SENDER_ID < user.id ? SENDER_ID : user.id;
        const userB = SENDER_ID < user.id ? user.id : SENDER_ID;
        const isRecipientB = userB === user.id;
        await q(`
          INSERT INTO dm_threads (user_a, user_b, last_message_id, last_message_at, unread_for_a, unread_for_b)
          VALUES ($1, $2, $3, NOW(), $4, $5)
          ON CONFLICT (user_a, user_b) DO UPDATE
            SET last_message_id = $3, last_message_at = NOW(),
                unread_for_a = dm_threads.unread_for_a + $4,
                unread_for_b = dm_threads.unread_for_b + $5
        `, [userA, userB, dm.id, isRecipientB ? 0 : 1, isRecipientB ? 1 : 0]);

        sent++;
      } catch (err) {
        errors++;
        if (errors <= 5) console.error(`[${BROADCAST_ID}] Error for ${user.id}:`, err.message);
      }
    }
    console.log(`[${BROADCAST_ID}] Progress: ${Math.min(i + BATCH_SIZE, allUsers.length)}/${allUsers.length} — sent: ${sent}, skipped: ${skipped}, errors: ${errors}`);
    if (i + BATCH_SIZE < allUsers.length) await sleep(DELAY_MS);
  }

  console.log(`[${BROADCAST_ID}] Done — sent: ${sent}, skipped: ${skipped}, errors: ${errors}`);
  await pool.end();
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
