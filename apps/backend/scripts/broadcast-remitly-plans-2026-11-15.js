#!/usr/bin/env node
'use strict';
/**
 * broadcast-remitly-plans-2026-11-15.js
 *
 * DM from @SantinoFurioso announcing Remitly as a payment option
 * for all 4 plans (week / month / year / lifetime).
 *
 * Audience : all non-banned, non-lifetime free users with a telegram ID.
 * Dedup    : LIKE 'remitly-plans-2026-11-15%' — safe to rerun / add -v2.
 * Preview  : Santino (8599671840) + Lex (8f5f4dd1-…) always included.
 *
 * Fire via isolated docker run — NEVER docker exec pnptv-bot.
 */

const path = require('path');
const fs   = require('fs');

const BACKEND = fs.existsSync(path.join(__dirname, '../config/postgres.js'))
  ? path.resolve(__dirname, '..')
  : '/app/apps/backend';
const NM_ROOT = fs.existsSync(path.join(BACKEND, 'node_modules/dotenv'))
  ? path.join(BACKEND, 'node_modules')
  : path.join(BACKEND, '../../node_modules');
const nm = (pkg) => require(path.join(NM_ROOT, pkg));

try { nm('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { nm('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));

const DRY_RUN      = process.argv.includes('--dry-run');
const SENDER_ID    = '8599671840'; // @SantinoFurioso
const BROADCAST_ID = 'remitly-plans-2026-11-15';
const BATCH_SIZE   = 200;

const FORCE_PREVIEW = [
  '8599671840',                          // Santino — verify copy
  '8f5f4dd1-7bdb-4571-b026-e09d91113c91', // Lex
];

const HERO = {
  en: {
    media_url:       'https://pnptv.app/broadcast/flash50-2026-10-13.jpg',
    media_thumb_url: 'https://pnptv.app/broadcast/flash50-2026-10-13.jpg',
  },
  es: {
    media_url:       'https://pnptv.app/broadcast/flash50-2026-10-13.jpg',
    media_thumb_url: 'https://pnptv.app/broadcast/flash50-2026-10-13.jpg',
  },
};

const COPY = {
  en: `Hey 💕

New way to pay for PNPtv! PRIME — send money from the USA via Remitly. Fast, trusted, no crypto needed.

Pick your plan:
• Week ($14.99) → remit.ly/28ph3107
• Month ($24.99) → remit.ly/1e8wq0ja
• Year ($99.99) → remit.ly/2gc69pbr
• Lifetime ($99.99) → remit.ly/32i1l4js

After sending, tap below to activate your membership.

Questions? remitly.com/us/en/help

— Santino 🔥`,

  es: `Hola 💕

Nueva forma de pagar PNPtv! PRIME — envía dinero desde USA por Remitly. Rápido, confiable, sin cripto.

Elige tu plan:
• Semana ($14.99) → remit.ly/28ph3107
• Mes ($24.99) → remit.ly/1e8wq0ja
• Año ($99.99) → remit.ly/2gc69pbr
• De por vida ($99.99) → remit.ly/32i1l4js

Después de enviar, toca abajo para activar tu membresía.

¿Preguntas? remitly.com/us/en/help

— Santino 🔥`,
};

// Free users with telegram only — lifetime members already have access.
const AUDIENCE_SQL = `
  SELECT u.id, COALESCE(u.language, 'en') AS language
    FROM users u
   WHERE u.tier != 'banned'
     AND (u.username IS NULL OR u.username NOT LIKE 'deleted_%')
     AND u.telegram IS NOT NULL AND u.telegram != ''
     AND (
       u.id = ANY($1::text[])
       OR (
         u.tier = 'free'
         AND NOT EXISTS (
           SELECT 1 FROM user_entitlements ue
            WHERE ue.user_id = u.id
              AND ue.is_lifetime = true
              AND ue.is_consumed = false
         )
       )
     )
   ORDER BY u.id
`;

const resolveLang = (raw) => (String(raw || '').toLowerCase().startsWith('es') ? 'es' : 'en');

async function main() {
  console.log(`\n═ broadcast — ${BROADCAST_ID} ═`);
  console.log(` Sender: ${SENDER_ID} (@SantinoFurioso)`);
  if (DRY_RUN) console.log(' MODE: DRY RUN\n');

  const { rows: users } = await query(AUDIENCE_SQL, [FORCE_PREVIEW]);

  // Campaign-wide dedup — LIKE so -v2 reruns never re-hit the full audience.
  const { rows: alreadyRows } = await query(`
    SELECT recipient_id FROM direct_messages
     WHERE sender_id = $1
       AND meta->>'broadcastId' LIKE $2
  `, [SENDER_ID, `${BROADCAST_ID}%`]);
  const alreadySent = new Set(alreadyRows.map((r) => r.recipient_id));

  const targets  = users.filter((u) => !alreadySent.has(u.id));
  const byLang   = { en: 0, es: 0 };
  for (const u of targets) byLang[resolveLang(u.language)]++;

  console.log(`   Eligible : ${users.length}`);
  console.log(`   Already  : ${alreadySent.size}`);
  console.log(`   New      : ${targets.length}  (EN ${byLang.en} · ES ${byLang.es})`);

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
    const { media_url, media_thumb_url } = HERO[lang];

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
      `, [SENDER_ID, content, ins.map((r) => r.id), ins.map((r) => r.recipient_id)]);

      const done = Math.min(i + BATCH_SIZE, ids.length);
      if (done % 1000 === 0 || done >= ids.length) {
        process.stdout.write(`   [${lang}] ${done}/${ids.length}\n`);
      }
    }
  }

  console.log(`\n═ done — ${inserted} DMs inserted ═\n`);
  process.exit(0);
}

main().catch((err) => { console.error('Fatal:', err); process.exit(1); });
