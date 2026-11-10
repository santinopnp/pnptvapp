#!/usr/bin/env node
'use strict';

/**
 * broadcast-dm-remitly-recovery-2026-11-09.js
 *
 * Targeted DM to users who had a failed checkout attempt in the last 48h.
 * From @SantinoFurioso — tells them payment didn't go through + Remitly alt.
 *
 * Fire via isolated docker run — NEVER docker exec pnptv-bot.
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');

try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));

const DRY_RUN      = process.argv.includes('--dry-run');
const SENDER_ID    = '8599671840'; // @SantinoFurioso
const BROADCAST_ID = 'remitly-recovery-2026-11-09';
const BATCH_SIZE   = 200;

const FORCE_IDS = [
  '8599671840',
  '8f5f4dd1-7bdb-4571-b026-e09d91113c91',
];

const HERO = {
  media_url:       'https://pnptv.app/broadcast/flash50-2026-10-13.jpg',
  media_thumb_url: 'https://pnptv.app/broadcast/flash50-2026-10-13.jpg',
};

const COPY = {
  en: `Papi — I saw you tried to pay and it didn't go through. I'm sorry about that. 💕

The checkout is now fixed, but if you still have trouble there's another way to pay:

1. Go to remitly.com
2. Send to a Colombian bank:
   • Bank: Breve
   • Account: 3028573797
   • Name: Carlos Jimenez
3. Screenshot the confirmation and reply here

Pick your amount:
💎 Lifetime PRIME — $50 → https://pnptv.app/lifetime50
💎 Lifetime PRIME — $100 → https://pnptv.app/lifetime100

I'll activate your membership manually. 🔥
— Santino`,

  es: `Papi — vi que intentaste pagar y no pudo completarse. Lo siento mucho. 💕

El checkout ya está arreglado, pero si sigues con problemas hay otra forma de pagar:

1. Entra a remitly.com
2. Envía a un banco colombiano:
   • Banco: Breve
   • Cuenta: 3028573797
   • Nombre: Carlos Jimenez
3. Tómale captura a la confirmación y respóndeme aquí

Elige tu monto:
💎 Lifetime PRIME — $50 → https://pnptv.app/lifetime50
💎 Lifetime PRIME — $100 → https://pnptv.app/lifetime100

Yo activo tu membresía a mano. 🔥
— Santino`,
};

// Only users who had a failed checkout attempt in the last 48h (deduplicated by user)
const AUDIENCE_SQL = `
  SELECT DISTINCT ON (cp.pnptv_user_id)
         cp.pnptv_user_id AS id,
         COALESCE(u.language, 'en') AS language
    FROM checkout_payments cp
    JOIN users u ON u.id = cp.pnptv_user_id
   WHERE cp.status = 'failed_unconfirmed'
     AND cp.created_at > NOW() - INTERVAL '48 hours'
     AND cp.pnptv_user_id IS NOT NULL
     AND (
       cp.pnptv_user_id = ANY($1::text[])
       OR NOT EXISTS (
         SELECT 1 FROM user_entitlements ue
          WHERE ue.user_id = cp.pnptv_user_id
            AND ue.is_lifetime = true
            AND ue.is_consumed = false
       )
     )
   ORDER BY cp.pnptv_user_id, cp.created_at DESC
`;

const resolveLang = (raw) => (String(raw || '').toLowerCase().startsWith('es') ? 'es' : 'en');

async function main() {
  console.log(`\n═ broadcast — ${BROADCAST_ID} ═`);
  console.log(` Sender: ${SENDER_ID} (@SantinoFurioso)`);
  if (DRY_RUN) console.log(' MODE: DRY RUN\n');

  const { rows: users } = await query(AUDIENCE_SQL, [FORCE_IDS]);

  const { rows: alreadyRows } = await query(`
    SELECT recipient_id FROM direct_messages
     WHERE sender_id = $1 AND meta->>'broadcastId' LIKE $2
  `, [SENDER_ID, `${BROADCAST_ID}%`]);
  const alreadySent = new Set(alreadyRows.map((r) => r.recipient_id));

  const targets = users.filter((u) => !alreadySent.has(u.id));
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
    const content = COPY[lang];

    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      const batch = ids.slice(i, i + BATCH_SIZE);
      const { rows: ins } = await query(`
        INSERT INTO direct_messages
          (sender_id, recipient_id, content, media_url, media_type, media_thumb_url, meta)
        SELECT $1, t.id, $2, $3, 'image', $4, $5::jsonb
          FROM unnest($6::text[]) AS t(id)
        RETURNING id, recipient_id
      `, [SENDER_ID, content, HERO.media_url, HERO.media_thumb_url, meta, batch]);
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
      if (done >= ids.length) console.log(`   [${lang}] ${done}/${ids.length}`);
    }
  }

  console.log(`\n═ done — ${inserted} DMs inserted ═\n`);
  process.exit(0);
}

main().catch((err) => { console.error('Fatal:', err); process.exit(1); });
