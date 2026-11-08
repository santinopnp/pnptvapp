#!/usr/bin/env node
'use strict';

/**
 * broadcast-santino-dm-launch-2026-11-05.js
 *
 * Platform-wide launch broadcast for the new "DM Santino directly" feature.
 * Targets all active users who do NOT already have ≥60 Ru$h (those users
 * get the warm-audience script instead).
 *
 * Checklist before firing:
 *   [x] BROADCAST_ID set + unique
 *   [x] AUDIENCE_SQL: all active non-banned, excludes warm (≥60 Rush) audience
 *       (fire warm script first, then this one)
 *   [ ] Set HERO.en / HERO.es to real promo image (host at pnptv.app/creators/)
 *   [ ] Dry-run: `./run-broadcast.sh --dry-run <script>` → expect ~8k-11k targets
 *   [ ] Santino + Lex force-included for QA
 *   [ ] Fire via isolated docker run (never docker exec pnptv-bot)
 *   [ ] Verify Santino + Lex got their copies
 *
 * Fire ORDER: warm script first → this script 30 min later.
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');

try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));

const DRY_RUN      = process.argv.includes('--dry-run');
const SENDER_ID    = '8552451957'; // @pnptv platform account
const BROADCAST_ID = 'santino-dm-launch-2026-11-05';
const BATCH_SIZE   = 200;

const FORCE_IDS = [
  '8599671840',                            // Santino
  '8f5f4dd1-7bdb-4571-b026-e09d91113c91',  // Lex
];

const HERO = {
  en: {
    media_url:       'https://pnptv.app/videos/rush-marketing-vertical-en.jpg',
    media_thumb_url: 'https://pnptv.app/videos/rush-marketing-vertical-en.jpg',
  },
  es: {
    media_url:       'https://pnptv.app/videos/rush-marketing-vertical-es.jpg',
    media_thumb_url: 'https://pnptv.app/videos/rush-marketing-vertical-es.jpg',
  },
};

const COPY = {
  en: `You can now DM Santino — for real. 💎

Send him a private message directly. Each message costs 60 Ru$h.
Load up and go.

👉 https://pnptv.app/dm/8599671840

— PNPtv!`,

  es: `Ahora podés escribirle a Santino — de verdad. 💎

Mandále un mensaje privado directamente. Cada mensaje cuesta 60 Ru$h.
Cargá y arrancá.

👉 https://pnptv.app/dm/8599671840

— PNPtv!`,
};

// Broad audience: active users who do NOT already have ≥60 Rush
// (those get the warm-audience broadcast instead)
const AUDIENCE_SQL = `
  SELECT u.id, COALESCE(u.language, 'en') AS language
    FROM users u
   WHERE COALESCE(u.is_active, true) = true
     AND u.role != 'banned'
     AND (u.username IS NULL OR u.username NOT LIKE 'deleted_%')
     AND u.id != $1
     AND (
       u.id = ANY($2::text[])
       OR (
         u.id::text NOT IN ('8599671840', '8f5f4dd1-7bdb-4571-b026-e09d91113c91', '8552451957')
         AND NOT EXISTS (
           SELECT 1 FROM user_token_wallets w
            WHERE w.user_id = u.id::text
              AND w.balance_tokens >= 60
         )
       )
     )
   ORDER BY u.id
`;

const resolveLang = (raw) => (String(raw || '').toLowerCase().startsWith('es') ? 'es' : 'en');

async function main() {
  console.log(`\n═ broadcast — ${BROADCAST_ID} ═`);
  console.log(` Sender: ${SENDER_ID}`);
  if (DRY_RUN) console.log(' MODE: DRY RUN\n');

  const { rows: users } = await query(AUDIENCE_SQL, [SENDER_ID, FORCE_IDS]);

  const { rows: alreadyRows } = await query(`
    SELECT recipient_id FROM direct_messages
     WHERE sender_id = $1 AND meta->>'broadcastId' = $2
  `, [SENDER_ID, BROADCAST_ID]);
  const alreadySent = new Set(alreadyRows.map((r) => r.recipient_id));

  const targets = users.filter((u) => !alreadySent.has(u.id));
  const byLang = { en: 0, es: 0 };
  for (const u of targets) byLang[resolveLang(u.language)]++;

  console.log(`   Eligible: ${users.length} · already sent: ${alreadySent.size} · new: ${targets.length}`);
  console.log(`     • EN: ${byLang.en} · ES: ${byLang.es}`);

  if (DRY_RUN) {
    console.log('\n── EN ──\n' + COPY.en + '\n\n── ES ──\n' + COPY.es + '\n');
    process.exit(0);
  }
  if (!targets.length) { console.log('nothing to send'); process.exit(0); }

  const meta = JSON.stringify({ broadcastId: BROADCAST_ID });
  const byLangTargets = { en: [], es: [] };
  for (const u of targets) byLangTargets[resolveLang(u.language)].push(u.id);

  let inserted = 0;
  for (const lang of ['en', 'es']) {
    const ids = byLangTargets[lang];
    if (!ids.length) continue;
    const content = COPY[lang];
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
          last_message = EXCLUDED.last_message,
          last_message_at = NOW(),
          last_message_id = EXCLUDED.last_message_id,
          unread_for_a = dm_threads.unread_for_a + CASE WHEN dm_threads.user_a = $1 THEN 0 ELSE 1 END,
          unread_for_b = dm_threads.unread_for_b + CASE WHEN dm_threads.user_a = $1 THEN 1 ELSE 0 END
      `, [SENDER_ID, content, ins.map((r) => r.id), ins.map((r) => r.recipient_id)]);

      const done = Math.min(i + BATCH_SIZE, ids.length);
      if (done % 500 === 0 || done >= ids.length) console.log(`   [${lang}] ${done}/${ids.length}`);
    }
  }

  console.log(`\n═ done — ${inserted} DMs ═\n`);
  process.exit(0);
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
