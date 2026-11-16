#!/usr/bin/env node
'use strict';

/**
 * broadcast-dm-lifetime100-remitly-2026-11-16.js
 *
 * Promotes the Lifetime100 plan with Remitly as a co-equal payment option
 * alongside crypto. Includes brief anti-scam safety tips.
 *
 * Audience: active non-banned users without a lifetime entitlement.
 *
 * Fire via isolated docker run — NEVER docker exec pnptv-bot.
 *
 * docker run --rm --network pnptvapp_pnptvapp_net \
 *   -e NODE_ENV=production \
 *   -e POSTGRES_HOST=pg-pnptv -e POSTGRES_PORT=5432 \
 *   -e POSTGRES_DATABASE=pnptvbot -e POSTGRES_USER=pnptvbot \
 *   -e POSTGRES_PASSWORD=... -e POSTGRES_SSL=false \
 *   -v /opt/pnptvapp/apps/backend:/app/backend \
 *   pnptv-bot:latest \
 *   node /app/backend/scripts/broadcast-dm-lifetime100-remitly-2026-11-16.js [--dry-run]
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');

try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));

const DRY_RUN      = process.argv.includes('--dry-run');
const SENDER_ID    = '8552451957'; // @pnptv platform account
const BROADCAST_ID = 'lifetime100-remitly-2026-11-16';
const BATCH_SIZE   = 200;

const FORCE_IDS = [
  '8599671840',                            // Santino — verify copy
  '8f5f4dd1-7bdb-4571-b026-e09d91113c91',  // Lex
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
  en: `Own PNPtv! for life — not rent it.

One payment. Lifetime PRIME. Every drop, every room, every moment we build from here — yours forever.

$99.99 · only 10 spots left.

Pay with crypto or send via Remitly (bank transfer from the USA — your banking details go directly to Remitly, never to us).

Stay safe:
• Only use the official link: pnptv.app/lifetime100
• We will never DM you asking for card numbers or passwords
• Any "lifetime" link that isn't pnptv.app is a scam

→ pnptv.app/lifetime100

— PNPtv!`,

  es: `Sé dueño de PNPtv! para siempre — no lo rentes.

Un solo pago. PRIME de por vida. Todo lo que creemos desde hoy — tuyo para siempre.

$99.99 · solo quedan 10 lugares.

Paga con crypto o envía por Remitly (transferencia bancaria desde USA — tus datos van directo a Remitly, nunca a nosotros).

Mantente seguro:
• Solo usa el enlace oficial: pnptv.app/lifetime100
• Nunca te pediremos números de tarjeta ni contraseñas por DM
• Cualquier link de "lifetime" que no sea pnptv.app es una estafa

→ pnptv.app/lifetime100

— PNPtv!`,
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
         SELECT 1 FROM user_entitlements ue
          WHERE ue.user_id = u.id
            AND ue.is_lifetime = true
            AND ue.is_consumed = false
       )
     )
   ORDER BY u.id
`;

const resolveLang = (raw) => (String(raw || '').toLowerCase().startsWith('es') ? 'es' : 'en');

async function main() {
  console.log(`\n═ broadcast — ${BROADCAST_ID} ═`);
  console.log(` Sender: ${SENDER_ID} (@pnptv)`);
  if (DRY_RUN) console.log(' MODE: DRY RUN\n');

  const { rows: users } = await query(AUDIENCE_SQL, [SENDER_ID, FORCE_IDS]);

  // Dedup against entire remitly campaign namespace (not just this run's ID)
  const { rows: alreadyRows } = await query(`
    SELECT recipient_id FROM direct_messages
     WHERE sender_id = $1
       AND meta->>'broadcastId' LIKE 'lifetime100-remitly-%'
  `, [SENDER_ID]);
  const alreadySent = new Set(alreadyRows.map((r) => r.recipient_id));

  // FORCE_IDS always get through regardless of prior sends
  const targets = users.filter((u) => !alreadySent.has(u.id) || FORCE_IDS.includes(u.id));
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
        console.log(`   [${lang}] ${done}/${ids.length}`);
      }
    }
  }

  console.log(`\n═ done — ${inserted} DMs inserted ═\n`);
  process.exit(0);
}

main().catch((err) => { console.error('Fatal:', err); process.exit(1); });
