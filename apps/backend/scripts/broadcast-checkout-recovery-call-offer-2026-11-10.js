#!/usr/bin/env node
'use strict';

/**
 * broadcast-checkout-recovery-call-offer-2026-11-10.js
 *
 * Follow-up DM to users whose checkout payment failed.
 * Offers a free private call with Santino + Lex if they complete
 * payment via Remitly. Includes full bank instructions.
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');

try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));

const DRY_RUN      = process.argv.includes('--dry-run');
const SENDER_ID    = '8599671840'; // @SantinoFurioso
const BROADCAST_ID = 'checkout-recovery-call-offer-2026-11-10';
const BATCH_SIZE   = 200;

const FORCE_IDS = [
  '8599671840',
  '8f5f4dd1-7bdb-4571-b026-e09d91113c91',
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
  en: `Papi — I need to be honest with you. 💙

We're fighting to keep PNPtv alive right now. Your support today would mean everything.

Here's what I want to do for you: if you complete your payment through Remitly, I'll personally book you a FREE private call with me and Lex. Just us three.

Here's how:

1. Go to remitly.com
2. Send $100 to a Colombian bank:
     • Bank: Breve
     • Account: 3028573797
     • Name: Carlos Jimenez
3. Screenshot the confirmation
4. DM it to me right here

I'll activate your Lifetime PRIME and lock in your free call personally.

You tried to pay once already — that matters to me. Let's make it happen. 🔥

— Santino`,

  es: `Papi — necesito ser honesto contigo. 💙

Estamos luchando para mantener PNPtv vivo ahora mismo. Tu apoyo hoy significaría todo.

Esto es lo que quiero hacer por ti: si completas tu pago por Remitly, yo mismo te voy a reservar una llamada privada GRATIS con Lex y conmigo. Solo nosotros tres.

Así es cómo:

1. Entra a remitly.com
2. Envía $100 a un banco colombiano:
     • Banco: Breve
     • Cuenta: 3028573797
     • Nombre: Carlos Jimenez
3. Tómale captura a la confirmación
4. Mándasela aquí por DM

Yo activo tu PRIME de por vida y agendo tu llamada gratis personalmente.

Ya intentaste pagar una vez — eso me importa. Hagámoslo. 🔥

— Santino`,
};

// Same audience as the recovery DM — users with failed_unconfirmed payments
const AUDIENCE_SQL = `
  SELECT DISTINCT ON (cp.pnptv_user_id)
         cp.pnptv_user_id AS id,
         COALESCE(u.language, 'en') AS language
    FROM checkout_payments cp
    JOIN users u ON u.id = cp.pnptv_user_id
   WHERE cp.status = 'failed_unconfirmed'
     AND cp.failure_reason LIKE '%never arrived%'
     AND cp.pnptv_user_id IS NOT NULL
     AND COALESCE(u.is_active, true) = true
     AND u.role != 'banned'
     AND (u.username IS NULL OR u.username NOT LIKE 'deleted_%')
     AND cp.pnptv_user_id::text NOT IN ($1, '8552451957')
     AND (
       cp.pnptv_user_id = ANY($2::text[])
       OR cp.pnptv_user_id NOT IN (
         SELECT ue.user_id FROM user_entitlements ue
          WHERE ue.is_lifetime = true AND ue.is_consumed = false
       )
     )
   ORDER BY cp.pnptv_user_id, cp.created_at DESC
`;

const resolveLang = (raw) => (String(raw || '').toLowerCase().startsWith('es') ? 'es' : 'en');

async function main() {
  console.log(`\n═ broadcast — ${BROADCAST_ID} ═`);
  console.log(` Sender: ${SENDER_ID} (@SantinoFurioso)`);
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
      if (done >= ids.length) console.log(`   [${lang}] ${done}/${ids.length}`);
    }
  }

  console.log(`\n═ done — ${inserted} DMs inserted ═\n`);
  process.exit(0);
}

main().catch((err) => { console.error('Fatal:', err); process.exit(1); });
