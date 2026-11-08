#!/usr/bin/env node
'use strict';

/**
 * broadcast-lifetime100-wave2-2026-11-08.js
 *
 * Second-wave DM from @SantinoFurioso to users active in the last 24h
 * who have NOT yet received the lifetime100 flash DM and have no lifetime.
 * ~active non-lifetime users online right now.
 *
 * Fire via isolated docker run — never docker exec pnptv-bot.
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');

try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));

const DRY_RUN      = process.argv.includes('--dry-run');
const SENDER_ID    = '8599671840'; // @SantinoFurioso
const BROADCAST_ID = 'lifetime100-wave2-2026-11-08';
const BATCH_SIZE   = 200;

const HERO = {
  media_url:       'https://pnptv.app/broadcast/flash50-2026-10-13.jpg',
  media_thumb_url: 'https://pnptv.app/broadcast/flash50-2026-10-13.jpg',
};

const COPY = {
  en: `Papi — this is Santino. 🔥

Lifetime PRIME is $50 right now and it closes in a few hours. I mean it — after tonight this price is gone.

One payment, forever in 👇
https://pnptv.app/lifetime100

— Santino`,

  es: `Papi — soy Santino. 🔥

PRIME DE POR VIDA está a $50 ahora mismo y cierra en unas horas. En serio — después de esta noche este precio se va.

Un pago, para siempre 👇
https://pnptv.app/lifetime100

— Santino`,
};

// Active in last 24h, no lifetime, haven't gotten the wave-1 Lex DM
const AUDIENCE_SQL = `
  SELECT u.id, COALESCE(u.language, 'en') AS language
    FROM users u
   WHERE u.last_active > NOW() - INTERVAL '24 hours'
     AND COALESCE(u.is_active, true) = true
     AND u.role != 'banned'
     AND (u.username IS NULL OR u.username NOT LIKE 'deleted_%')
     AND u.id != $1
     AND NOT EXISTS (
       SELECT 1 FROM user_entitlements ue
        WHERE ue.user_id = u.id
          AND ue.is_lifetime = true
          AND ue.is_consumed = false
     )
   ORDER BY u.last_active DESC
`;

const resolveLang = raw => (String(raw || '').toLowerCase().startsWith('es') ? 'es' : 'en');

async function main() {
  console.log(`\n═ broadcast — ${BROADCAST_ID} ═`);
  console.log(` Sender: ${SENDER_ID} (@SantinoFurioso)`);
  if (DRY_RUN) console.log(' MODE: DRY RUN\n');

  const { rows: users } = await query(AUDIENCE_SQL, [SENDER_ID]);

  // Dedup: skip anyone already hit by this campaign
  const { rows: alreadyRows } = await query(`
    SELECT recipient_id FROM direct_messages
     WHERE sender_id = $1
       AND meta->>'broadcastId' LIKE $2
  `, [SENDER_ID, `${BROADCAST_ID}%`]);
  const alreadySent = new Set(alreadyRows.map(r => r.recipient_id));

  const targets = users.filter(u => !alreadySent.has(u.id));
  const byLang  = { en: 0, es: 0 };
  for (const u of targets) byLang[resolveLang(u.language)]++;

  console.log(`   Eligible: ${users.length} · already sent: ${alreadySent.size} · new: ${targets.length}`);
  console.log(`     • EN: ${byLang.en} · ES: ${byLang.es}`);

  if (DRY_RUN) {
    console.log('\n── EN ──\n' + COPY.en);
    console.log('\n── ES ──\n' + COPY.es + '\n');
    process.exit(0);
  }
  if (!targets.length) { console.log('nothing to send'); process.exit(0); }

  const meta      = JSON.stringify({ broadcastId: BROADCAST_ID });
  const byLangIds = { en: [], es: [] };
  for (const u of targets) byLangIds[resolveLang(u.language)].push(u.id);

  let inserted = 0;
  for (const lang of ['en', 'es']) {
    const ids = byLangIds[lang];
    if (!ids.length) continue;
    const content                        = COPY[lang];
    const { media_url, media_thumb_url } = HERO;

    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      const batch = ids.slice(i, i + BATCH_SIZE);

      const { rows: ins } = await query(`
        INSERT INTO direct_messages
          (sender_id, recipient_id, content, media_url, media_type, media_thumb_url, meta)
        SELECT $1, t.id, $2, $3, 'image', $4, $5::jsonb
          FROM unnest($6::text[]) AS t(id)
        RETURNING id, recipient_id
      `, [SENDER_ID, content, media_url, media_thumb_url, meta, batch]);
      inserted += ins.length;

      await query(`
        INSERT INTO dm_threads (user_a, user_b, last_message, last_message_at,
                                 unread_for_a, unread_for_b, last_message_id)
        SELECT LEAST($1, r.recipient_id), GREATEST($1, r.recipient_id),
               LEFT($2, 100), NOW(),
               CASE WHEN LEAST($1, r.recipient_id) = $1 THEN 0 ELSE 1 END,
               CASE WHEN LEAST($1, r.recipient_id) = $1 THEN 1 ELSE 0 END,
               r.id
          FROM unnest($3::bigint[], $4::text[]) AS r(id, recipient_id)
        ON CONFLICT (user_a, user_b) DO UPDATE SET
          last_message    = EXCLUDED.last_message,
          last_message_at = NOW(),
          last_message_id = EXCLUDED.last_message_id,
          unread_for_a    = dm_threads.unread_for_a
                            + CASE WHEN dm_threads.user_a = $1 THEN 0 ELSE 1 END,
          unread_for_b    = dm_threads.unread_for_b
                            + CASE WHEN dm_threads.user_a = $1 THEN 1 ELSE 0 END
      `, [SENDER_ID, content, ins.map(r => r.id), ins.map(r => r.recipient_id)]);

      const done = Math.min(i + BATCH_SIZE, ids.length);
      console.log(`   [${lang}] ${done}/${ids.length}`);
    }
  }

  console.log(`\n═ done — ${inserted} DMs inserted ═\n`);
  process.exit(0);
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
