#!/usr/bin/env node
'use strict';

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');

try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));

const DRY_RUN      = process.argv.includes('--dry-run');
const SENDER_ID    = '8f5f4dd1-7bdb-4571-b026-e09d91113c91'; // @PNPLATINOBOY
const BROADCAST_ID = 'lex-support-pnptv-2026-11-11';
const BATCH_SIZE   = 200;

const FORCE_IDS = [
  '8599671840',                           // @SantinoFurioso
  '8f5f4dd1-7bdb-4571-b026-e09d91113c91', // @PNPLATINOBOY
];

const HERO = {
  en: {
    media_url:       'https://pnptv.app/uploads/covers/8599671840-1793859938774.webp',
    media_thumb_url: 'https://pnptv.app/uploads/covers/8599671840-1793859938774.webp',
  },
  es: {
    media_url:       'https://pnptv.app/uploads/covers/8599671840-1793859938774.webp',
    media_thumb_url: 'https://pnptv.app/uploads/covers/8599671840-1793859938774.webp',
  },
};

const COPY = {
  en: `Hey — it's Lex. 💙

I don't usually reach out like this, but I need you to hear this from me directly.

PNPtv needs your support right now. Santino and I have been pouring everything into this platform — for you, for this community. And right now, we're in a critical moment.

If PNPtv has ever meant something to you — the content, the connections, the space we've built together — please show up for us today.

You can become PRIME (starting at $14.99) or make a one-time donation:

👉 https://pnptv.app/subscribe
💛 https://pnptv.app/donate

Every single contribution keeps us alive.

Thank you for being here. I love this community.

— Lex 🖤`,

  es: `Hola — soy Lex. 💙

No suelo escribir así, pero necesito que escuches esto directamente de mí.

PNPtv necesita tu apoyo ahora mismo. Santino y yo hemos puesto todo en esta plataforma — para ti, para esta comunidad. Y ahora estamos en un momento crítico.

Si PNPtv alguna vez significó algo para ti — el contenido, las conexiones, el espacio que construimos juntos — por favor aparece hoy.

Puedes volverte PRIME (desde $14.99) o hacer una donación única:

👉 https://pnptv.app/subscribe
💛 https://pnptv.app/donate

Cada contribución nos mantiene vivos.

Gracias por estar aquí. Amo esta comunidad.

— Lex 🖤`,
};

// ALL active non-banned users including PRIME and lifetime
const AUDIENCE_SQL = `
  SELECT u.id, COALESCE(u.language, 'en') AS language
    FROM users u
   WHERE COALESCE(u.is_active, true) = true
     AND u.role != 'banned'
     AND (u.username IS NULL OR u.username NOT LIKE 'deleted_%')
     AND u.id::text != $1
     AND (
       u.id::text = ANY($2::text[])
       OR u.id::text NOT IN ('8599671840', '8552451957')
     )
   ORDER BY u.id
`;

const resolveLang = (raw) => (String(raw || '').toLowerCase().startsWith('es') ? 'es' : 'en');

async function main() {
  console.log(`\n═ broadcast — ${BROADCAST_ID} ═`);
  console.log(` Sender: ${SENDER_ID} (@PNPLATINOBOY)`);
  if (DRY_RUN) console.log(' MODE: DRY RUN\n');

  const { rows: users } = await query(AUDIENCE_SQL, [SENDER_ID, FORCE_IDS]);

  const { rows: alreadyRows } = await query(`
    SELECT recipient_id FROM direct_messages
     WHERE sender_id = $1
       AND meta->>'broadcastId' = $2
  `, [SENDER_ID, BROADCAST_ID]);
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
      if (done % 1000 === 0 || done >= ids.length) console.log(`   [${lang}] ${done}/${ids.length}`);
    }
  }

  console.log(`\n═ done — ${inserted} DMs inserted ═\n`);
  process.exit(0);
}

main().catch((err) => { console.error('Fatal:', err); process.exit(1); });
