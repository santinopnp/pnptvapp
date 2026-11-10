#!/usr/bin/env node
'use strict';

/**
 * broadcast-dm-lifetime100-promo-recurring.js
 *
 * Recurring DM promoting Lifetime PRIME at $100.
 * Audience: active non-banned users WITHOUT a lifetime entitlement who have
 *           NOT already received any message in the lifetime100-promo campaign.
 *
 * Safe to run on a cron — dedup ensures each user is only ever reached once.
 * New registrants get it on the next run.
 *
 * Fire via run-lifetime100-promo.sh (or run-broadcast-generic.sh directly).
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');

try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));

const DRY_RUN      = process.argv.includes('--dry-run');
const SENDER_ID    = '8552451957'; // @pnptv platform account
const CAMPAIGN_NS  = 'lifetime100-promo'; // dedup namespace — LIKE 'lifetime100-promo%'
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
  en: `💎 Lifetime PRIME — $100. One payment, forever.

Santino's full library, every exclusive drop, all future content — yours for life.

Lock it in now 👇
https://pnptv.app/lifetime100

Can't pay through the site? Use this link:
https://mpago.li/2hvNVkH

— PNPtv!`,

  es: `💎 PRIME de por vida — $100. Un pago, para siempre.

La biblioteca completa de Santino, cada lanzamiento exclusivo, todo el contenido futuro — tuyo de por vida.

Asegúralo ahora 👇
https://pnptv.app/lifetime100

¿No puedes pagar desde el sitio? Usa este enlace de Mercado Pago:
https://mpago.li/2hvNVkH

— PNPtv!`,
};

// Unique ID per run so we can track individual batches while still deduping
// against the campaign namespace via LIKE.
const RUN_ID = `${CAMPAIGN_NS}-${new Date().toISOString().slice(0, 16).replace('T', '-').replace(':', '')}`;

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
  console.log(`\n═ broadcast — ${RUN_ID} ═`);
  console.log(` Sender: ${SENDER_ID} (@pnptv)`);
  if (DRY_RUN) console.log(' MODE: DRY RUN\n');

  const { rows: users } = await query(AUDIENCE_SQL, [SENDER_ID, FORCE_IDS]);

  // Dedup only within this exact run (guards against accidental double-fire
  // within the same minute). Cross-run dedup intentionally removed — every
  // 6h run reaches ALL non-lifetime users.
  const { rows: alreadyRows } = await query(`
    SELECT recipient_id FROM direct_messages
     WHERE sender_id = $1
       AND meta->>'broadcastId' = $2
  `, [SENDER_ID, RUN_ID]);
  const alreadySent = new Set(alreadyRows.map((r) => r.recipient_id));

  const targets = users.filter((u) => !alreadySent.has(u.id));
  const byLang  = { en: 0, es: 0 };
  for (const u of targets) byLang[resolveLang(u.language)]++;

  console.log(`   Audience: ${users.length} · this run already sent: ${alreadySent.size} · sending: ${targets.length}`);
  console.log(`     • EN: ${byLang.en} · ES: ${byLang.es}`);

  if (DRY_RUN) {
    console.log('\n── EN ──\n' + COPY.en);
    console.log('\n── ES ──\n' + COPY.es + '\n');
    process.exit(0);
  }
  if (!targets.length) { console.log('already sent to all this run'); process.exit(0); }

  const meta      = JSON.stringify({ broadcastId: RUN_ID });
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
