#!/usr/bin/env node
'use strict';
/**
 * broadcast-push-optin-nudge-2026-11-13.js
 * DM from @SantinoFurioso to all active users who do NOT have a push
 * subscription yet. Goal: grow push audience so future flash sales reach
 * more people in real time (today's flash hit only 69 push subscribers vs
 * 13,080 DM recipients — huge gap).
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));

const DRY_RUN = process.argv.includes('--dry-run');
const SENDER_ID = '8599671840'; // @SantinoFurioso
const BROADCAST_ID = 'push-optin-nudge-2026-11-13';
const BATCH_SIZE = 200;
const FORCE_IDS = ['8f5f4dd1-7bdb-4571-b026-e09d91113c91']; // Lex

const COPY = {
  en: `Hey — real quick.

Flash sales go out to push subscribers 30s before they hit the inbox. Tonight's $50 flash: only 69 people got the real-time ping (out of 13,000+).

Turn on notifications so you don't miss the next one:
👆 Tap the ⚡ Flash alerts pill (bottom-right) next time you open the app.

Takes 2 seconds. Won't spam you — only flash drops + the biggest stuff.

— Santino`,
  es: `Hola — rápido.

Las ofertas flash salen a push 30s antes del inbox. La de hoy ($50): solo 69 personas recibieron el ping real-time (de 13,000+).

Activa las notificaciones para no perderte la próxima:
👆 Toca la pastilla "⚡ Avisos flash" (abajo a la derecha) la próxima vez que abras la app.

Toma 2 segundos. No te vamos a spamear — solo ofertas flash y cosas grandes.

— Santino`,
};

const AUDIENCE_SQL = `
  SELECT u.id, COALESCE(u.language, 'en') AS language
    FROM users u
   WHERE COALESCE(u.is_active, true) = true
     AND u.role != 'banned'
     AND (u.username IS NULL OR u.username NOT LIKE 'deleted_%')
     AND u.id != $1
     AND (
       u.id = ANY($2::text[])
       OR NOT EXISTS (
         SELECT 1 FROM push_subscriptions ps WHERE ps.user_id = u.id
       )
     )
   ORDER BY u.id
`;

const resolveLang = (raw) => (String(raw || '').toLowerCase().startsWith('es') ? 'es' : 'en');

async function main() {
  console.log(`\n═ ${BROADCAST_ID} ═`);
  const { rows: users } = await query(AUDIENCE_SQL, [SENDER_ID, FORCE_IDS]);
  const { rows: alreadyRows } = await query(`
    SELECT recipient_id FROM direct_messages
     WHERE sender_id = $1 AND meta->>'broadcastId' LIKE $2
  `, [SENDER_ID, 'push-optin-nudge-2026-11-13%']);
  const alreadySent = new Set(alreadyRows.map((r) => r.recipient_id));
  const targets = users.filter((u) => !alreadySent.has(u.id));
  console.log(` Eligible (no push sub): ${users.length} · already sent: ${alreadySent.size} · new: ${targets.length}`);
  if (DRY_RUN) { console.log('\n── EN ──\n' + COPY.en + '\n── ES ──\n' + COPY.es); process.exit(0); }
  if (!targets.length) { console.log('nothing to send'); process.exit(0); }

  const meta = JSON.stringify({ broadcastId: BROADCAST_ID });
  const byLangIds = { en: [], es: [] };
  for (const u of targets) byLangIds[resolveLang(u.language)].push(u.id);

  let inserted = 0;
  for (const lang of ['en', 'es']) {
    const ids = byLangIds[lang];
    if (!ids.length) continue;
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      const batch = ids.slice(i, i + BATCH_SIZE);
      const { rows: ins } = await query(`
        INSERT INTO direct_messages (sender_id, recipient_id, content, meta)
        SELECT $1, t.id, $2, $3::jsonb
          FROM unnest($4::text[]) AS t(id)
        RETURNING id, recipient_id
      `, [SENDER_ID, COPY[lang], meta, batch]);
      inserted += ins.length;

      await query(`
        INSERT INTO dm_threads (user_a, user_b, last_message, last_message_at, unread_for_a, unread_for_b, last_message_id)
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
          unread_for_a    = dm_threads.unread_for_a + CASE WHEN dm_threads.user_a = $1 THEN 0 ELSE 1 END,
          unread_for_b    = dm_threads.unread_for_b + CASE WHEN dm_threads.user_a = $1 THEN 1 ELSE 0 END
      `, [SENDER_ID, COPY[lang], ins.map((r) => r.id), ins.map((r) => r.recipient_id)]);

      const done = Math.min(i + BATCH_SIZE, ids.length);
      if (done % 1000 === 0 || done >= ids.length) console.log(`   [${lang}] ${done}/${ids.length}`);
    }
  }
  console.log(`\n═ done — ${inserted} DMs inserted ═\n`);
  process.exit(0);
}
main().catch((err) => { console.error('Fatal:', err); process.exit(1); });
