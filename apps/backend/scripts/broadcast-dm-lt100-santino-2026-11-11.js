#!/usr/bin/env node
'use strict';
/**
 * broadcast-dm-lt100-santino-2026-11-11.js
 * Personal DM from Santino promoting Lifetime PRIME $100.
 * Sender: @SantinoFurioso (8599671840)
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));

const DRY_RUN      = process.argv.includes('--dry-run');
const SENDER_ID    = '8599671840'; // @SantinoFurioso
const BROADCAST_ID = 'lt100-promo-2026-11-11-santino';
const BATCH_SIZE   = 200;

const FORCE_IDS = ['8f5f4dd1-7bdb-4571-b026-e09d91113c91']; // Lex always gets a copy

const HERO = {
  en: { media_url: 'https://pnptv.app/uploads/covers/8599671840-1793859938774.webp', media_thumb_url: 'https://pnptv.app/uploads/covers/8599671840-1793859938774.webp' },
  es: { media_url: 'https://pnptv.app/uploads/covers/8599671840-1793859938774.webp', media_thumb_url: 'https://pnptv.app/uploads/covers/8599671840-1793859938774.webp' },
};

const COPY = {
  en: `Hey papi 💕

I wanted to reach out personally. Lifetime PRIME is $100 — one payment and you get everything I make, forever.

Every video, every collab, every drop Lex and I put out. No monthly fees. Just $100 once and you're with us for life.

It genuinely means the world to me to have you here 🖤

https://pnptv.app/lifetime100

— Santino`,

  es: `Hola papi 💕

Quería escribirte personalmente. El PRIME de por vida cuesta $100 — un solo pago y tienes todo lo que hago, para siempre.

Cada video, cada collab, cada lanzamiento que Lex y yo subamos. Sin mensualidades. Solo $100 una vez y estás con nosotros de por vida.

De verdad significa todo para mí tenerte aquí 🖤

https://pnptv.app/lifetime100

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
  `, [SENDER_ID, 'lt100-promo-2026-11-11-santino%']);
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
