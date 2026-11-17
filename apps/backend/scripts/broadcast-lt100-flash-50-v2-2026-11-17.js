#!/usr/bin/env node
'use strict';
/**
 * broadcast-lt100-flash-50-v2-2026-11-17.js
 *
 * Follow-up to broadcast-lt100-flash-50-2026-11-17.js. The v1 sent at 08:35Z
 * was overwritten in the thread preview by a cron-fired $100 DM at 09:00Z
 * (/etc/cron.d/pnptv-lifetime100-promo — now disabled). The cron also ran
 * sed on the lifetime100 i18n file and the frontend CTA read $100 until
 * PR #113 landed at 08:48Z.
 *
 * This resend targets ONLY v1 recipients whose @pnptv thread still shows
 * unread messages on their side — i.e. they never opened either the $50
 * flash or the $100 promo. Users who already engaged are not re-DM'd.
 *
 * Copy drops the "$100 vuelve" line entirely so there is zero ambiguity
 * about the price.
 *
 * Fire via dedicated `docker run` — NEVER `docker exec pnptv-bot`.
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));

const DRY_RUN      = process.argv.includes('--dry-run');
const SENDER_ID    = '8552451957'; // @pnptv
const BROADCAST_ID = 'lt100-flash-50-v2-2026-11-17';
const BATCH_SIZE   = 200;

const FORCE_IDS = [
  '8599671840',                            // Santino
  '8f5f4dd1-7bdb-4571-b026-e09d91113c91',  // Lex
];

const HERO = {
  en: {
    media_url:       'https://pnptv.app/broadcast/lt100-flash-50-qr-2026-11-17.jpg',
    media_thumb_url: 'https://pnptv.app/broadcast/lt100-flash-50-qr-2026-11-17.jpg',
  },
  es: {
    media_url:       'https://pnptv.app/broadcast/lt100-flash-50-qr-2026-11-17.jpg',
    media_thumb_url: 'https://pnptv.app/broadcast/lt100-flash-50-qr-2026-11-17.jpg',
  },
};

const COPY = {
  en: `⚡ FLASH — Lifetime PRIME $50
50% off. 10 spots.

Santino & Lex's full library. Yours forever. One payment.

🔥 https://pnptv.app/lifetime50

Alt: scan the QR above with your banking app to pay by bank transfer.`,

  es: `⚡ FLASH — PRIME de por vida $50
50% off. 10 cupos.

La biblioteca completa de Santino y Lex. Tuya para siempre. Un solo pago.

🔥 https://pnptv.app/lifetime50

Alt: escanea el QR arriba con tu app bancaria para pagar por transferencia.`,
};

// Audience: v1 recipients whose @pnptv thread still has unread messages on
// their side (they haven't opened either the $50 flash or the $100 overlay).
// Exclude banned / deleted / already-lifetime. Force-include Santino + Lex.
const AUDIENCE_SQL = `
  SELECT DISTINCT dm.recipient_id AS id, COALESCE(u.language, 'en') AS language
    FROM direct_messages dm
    JOIN users u ON u.id = dm.recipient_id
    LEFT JOIN dm_threads t ON (
      (t.user_a = $1 AND t.user_b = dm.recipient_id) OR
      (t.user_b = $1 AND t.user_a = dm.recipient_id)
    )
   WHERE dm.sender_id = $1
     AND dm.meta->>'broadcastId' = 'lt100-flash-50-2026-11-17'
     AND COALESCE(u.is_active, true) = true
     AND u.role != 'banned'
     AND (u.username IS NULL OR u.username NOT LIKE 'deleted_%')
     AND (
       dm.recipient_id = ANY($2::text[])
       OR (
         NOT EXISTS (
           SELECT 1 FROM user_entitlements ue
            WHERE ue.user_id = dm.recipient_id
              AND ue.is_lifetime = true
              AND ue.is_consumed = false
         )
         AND (
           (t.user_a = dm.recipient_id AND t.unread_for_a > 0) OR
           (t.user_b = dm.recipient_id AND t.unread_for_b > 0)
         )
       )
     )
   ORDER BY id
`;

const resolveLang = (raw) => (String(raw || '').toLowerCase().startsWith('es') ? 'es' : 'en');

async function main() {
  console.log(`\n═ broadcast — ${BROADCAST_ID} ═`);
  console.log(` Sender: ${SENDER_ID} (@pnptv)`);
  if (DRY_RUN) console.log(' MODE: DRY RUN\n');

  const { rows: users } = await query(AUDIENCE_SQL, [SENDER_ID, FORCE_IDS]);

  // v2 dedup: namespace is unique so first-time v2 recipients are not blocked
  // by v1 history. Prevents v2 reruns (-v2.1 etc) from double-hitting.
  const { rows: alreadyRows } = await query(`
    SELECT recipient_id FROM direct_messages
     WHERE sender_id = $1
       AND meta->>'broadcastId' LIKE 'lt100-flash-50-v2-2026-11-17%'
  `, [SENDER_ID]);
  const alreadySent = new Set(alreadyRows.map((r) => r.recipient_id));

  const targets = users.filter((u) => !alreadySent.has(u.id) || FORCE_IDS.includes(u.id));
  const byLang  = { en: 0, es: 0 };
  for (const u of targets) byLang[resolveLang(u.language)]++;

  console.log(`   v1 recipients with unread: ${users.length}`);
  console.log(`   already sent v2: ${alreadySent.size} · new v2 targets: ${targets.length}`);
  console.log(`     • EN: ${byLang.en} · ES: ${byLang.es}`);

  if (DRY_RUN) {
    console.log('\n── EN ──\n' + COPY.en);
    console.log('\n── ES ──\n' + COPY.es + '\n');
    console.log('(dry run — no DMs inserted)');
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
