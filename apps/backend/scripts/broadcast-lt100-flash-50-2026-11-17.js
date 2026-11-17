#!/usr/bin/env node
'use strict';
/**
 * broadcast-lt100-flash-50-2026-11-17.js
 *
 * Platform DM from @pnptv announcing: 6h · 10 spots · Lifetime PRIME $50.
 * "6h · 10 spots" is marketing urgency only — backend accepts $50 lifetime50
 * purchases for as long as FLASH50_ENABLED=true + window is open in .env.production.
 *
 * Audience: active non-banned users without an existing lifetime entitlement.
 * Force-includes Santino + Lex so they verify delivery + rendering.
 *
 * Hero media: the bank-QR image stored at
 *   https://pnptv.app/broadcast/lt100-flash-50-qr-2026-11-17.jpg
 * so the alternative bank-transfer payment path is visible the moment the DM opens.
 *
 * Primary CTA: https://pnptv.app/lifetime50 (re-opened 2026-11-17, routes to the
 * Lifetime100 component which auto-swaps to the $50 plan config based on path).
 *
 * MUST be fired via a dedicated `docker run` container — NEVER `docker exec pnptv-bot`
 * (parallel `compose up -d pnptv-bot` runs kill exec'd processes mid-blast):
 *
 *   docker run --rm --network pnptvapp_pnptvapp_net \
 *     -e NODE_ENV=production \
 *     -e POSTGRES_HOST=pg-pnptv -e POSTGRES_PORT=5432 \
 *     -e POSTGRES_DATABASE=pnptvbot -e POSTGRES_USER=pnptvbot \
 *     -e POSTGRES_PASSWORD=... -e POSTGRES_SSL=false \
 *     -v /opt/pnptvapp/apps/backend:/app/apps/backend \
 *     pnptv-bot:latest \
 *     node /app/apps/backend/scripts/broadcast-lt100-flash-50-2026-11-17.js [--dry-run]
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));

const DRY_RUN      = process.argv.includes('--dry-run');
const SENDER_ID    = '8552451957'; // @pnptv platform account
const BROADCAST_ID = 'lt100-flash-50-2026-11-17';
const BATCH_SIZE   = 200;

const FORCE_IDS = [
  '8599671840',                            // Santino — verify copy
  '8f5f4dd1-7bdb-4571-b026-e09d91113c91',  // Lex — verify copy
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
  en: `⚡ FLASH — 6 HOURS · 10 SPOTS

Lifetime PRIME · $50 · 50% off.
Santino & Lex's full library. Yours forever.
Price snaps back to $100 when the timer ends.

🔥 https://pnptv.app/lifetime50

Alt payment: scan the QR above with your banking app to pay by bank transfer.`,

  es: `⚡ FLASH — 6 HORAS · 10 CUPOS

Lifetime PRIME · $50 · 50% off.
La biblioteca completa de Santino y Lex. Tuya para siempre.
El precio vuelve a $100 cuando acabe el contador.

🔥 https://pnptv.app/lifetime50

Pago alternativo: escanea el QR arriba con tu app bancaria para pagar por transferencia.`,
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

  // Dedup against the entire campaign namespace (not just this run's ID), so
  // any future -v2/-v3 rerun never double-hits a recipient.
  const { rows: alreadyRows } = await query(`
    SELECT recipient_id FROM direct_messages
     WHERE sender_id = $1
       AND meta->>'broadcastId' LIKE 'lt100-flash-50-2026-11-17%'
  `, [SENDER_ID]);
  const alreadySent = new Set(alreadyRows.map((r) => r.recipient_id));

  // FORCE_IDS always go through regardless of prior sends
  const targets = users.filter((u) => !alreadySent.has(u.id) || FORCE_IDS.includes(u.id));
  const byLang  = { en: 0, es: 0 };
  for (const u of targets) byLang[resolveLang(u.language)]++;

  console.log(`   Eligible: ${users.length} · already sent: ${alreadySent.size} · new: ${targets.length}`);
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
