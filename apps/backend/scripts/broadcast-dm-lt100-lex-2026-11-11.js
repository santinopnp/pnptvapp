#!/usr/bin/env node
'use strict';
/**
 * broadcast-dm-lt100-lex-2026-11-11.js
 * Personal DM from Lex promoting Lifetime PRIME $100.
 * Sender: @PNPLATINOBOY (8f5f4dd1-7bdb-4571-b026-e09d91113c91)
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));

const DRY_RUN      = process.argv.includes('--dry-run');
const SENDER_ID    = '8f5f4dd1-7bdb-4571-b026-e09d91113c91'; // @PNPLATINOBOY
const BROADCAST_ID = 'lt100-promo-2026-11-11-lex';
const BATCH_SIZE   = 200;

const FORCE_IDS = ['8599671840']; // Santino always gets a copy

const HERO = {
  en: { media_url: 'https://pnptv.app/uploads/covers/8599671840-1793859938774.webp', media_thumb_url: 'https://pnptv.app/uploads/covers/8599671840-1793859938774.webp' },
  es: { media_url: 'https://pnptv.app/uploads/covers/8599671840-1793859938774.webp', media_thumb_url: 'https://pnptv.app/uploads/covers/8599671840-1793859938774.webp' },
};

const COPY = {
  en: `Hey 💙

It's Lex. I wanted to reach out because Santino and I want you here with us — forever.

Lifetime PRIME is $100. One payment and you get every video we make together, every collab, every new drop. No subscriptions, no renewals, ever.

We pour everything into this platform for you. Come be part of it for life 🫶

https://pnptv.app/lifetime100

— Lex`,

  es: `Hola 💙

Soy Lex. Quería escribirte porque Santino y yo queremos que estés con nosotros — para siempre.

El PRIME de por vida es $100. Un pago y tienes cada video que hacemos juntos, cada collab, cada nuevo lanzamiento. Sin suscripciones, sin renovaciones, nunca.

Le ponemos todo a esta plataforma para ti. Ven a ser parte de esto de por vida 🫶

https://pnptv.app/lifetime100

— Lex`,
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
          WHERE ue.user_id = u.id AND ue.is_lifetime = true AND ue.is_consumed = false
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
  `, [SENDER_ID, 'lt100-promo-2026-11-11-lex%']);
  const alreadySent = new Set(alreadyRows.map((r) => r.recipient_id));

  const targets = users.filter((u) => !alreadySent.has(u.id));
  console.log(` Eligible: ${users.length} · already sent: ${alreadySent.size} · new: ${targets.length}`);
  if (DRY_RUN) { console.log('\n── EN ──\n' + COPY.en + '\n── ES ──\n' + COPY.es); process.exit(0); }
  if (!targets.length) { console.log('nothing to send'); process.exit(0); }

  const meta = JSON.stringify({ broadcastId: BROADCAST_ID });
  const byLangIds = { en: [], es: [] };
  for (const u of targets) byLangIds[resolveLang(u.language)].push(u.id);

  let inserted = 0;
  for (const lang of ['en', 'es']) {
    const ids = byLangIds[lang];
    if (!ids.length) continue;
    const { media_url, media_thumb_url } = HERO[lang];
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      const batch = ids.slice(i, i + BATCH_SIZE);
      const { rows: ins } = await query(`
        INSERT INTO direct_messages (sender_id, recipient_id, content, media_url, media_type, media_thumb_url, meta)
        SELECT $1, t.id, $2, $3, 'image', $4, $5::jsonb
          FROM unnest($6::text[]) AS t(id)
        RETURNING id, recipient_id
      `, [SENDER_ID, COPY[lang], media_url, media_thumb_url, meta, batch]);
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
