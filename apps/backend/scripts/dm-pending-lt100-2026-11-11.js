#!/usr/bin/env node
'use strict';
/**
 * dm-pending-lt100-2026-11-11.js
 * Personal DM from Santino to users who started but didn't complete Lifetime PRIME checkout.
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));

const DRY_RUN   = process.argv.includes('--dry-run');
const SENDER_ID = '8599671840'; // @SantinoFurioso

// Users who started checkout but didn't complete (payment IDs 125-128)
const TARGETS = [
  { id: '5659569624',                           lang: 'en', name: 'MoonstoneKD'       },  // 2 attempts
  { id: '1904934272',                           lang: 'es', name: 'quiquesandovalmx'  },  // 1 attempt
  { id: '96f9515f-3f0a-4568-8de2-5786b70664e3', lang: 'en', name: 'Burrow17'           },  // 1 attempt
];

const COPY = {
  en: (name) => `Hey ${name} 💙

I noticed you tried to grab Lifetime PRIME earlier and it looks like something may have gone wrong with the payment.

If your card was charged and you didn't get access, tell me and I'll sort it out personally right now.

If you want to try again: https://pnptv.app/lifetime100

Either way, I've got you 🖤

— Santino`,

  es: (name) => `Hola ${name} 💙

Vi que intentaste obtener el PRIME de por vida y parece que algo falló con el pago.

Si tu tarjeta fue cobrada y no tienes acceso, dímelo y lo arreglo personalmente ahora mismo.

Si quieres intentarlo de nuevo: https://pnptv.app/lifetime100

De cualquier forma, aquí estoy 🖤

— Santino`,
};

async function main() {
  console.log('\n═ dm-pending-lt100-2026-11-11 ═');

  for (const { id, lang, name } of TARGETS) {
    const content = COPY[lang](name);
    console.log(`\n→ ${name} (${id}) [${lang}]`);
    if (DRY_RUN) { console.log(content); continue; }

    const { rows: [dm] } = await query(`
      INSERT INTO direct_messages (sender_id, recipient_id, content, meta)
      VALUES ($1, $2, $3, $4::jsonb)
      RETURNING id
    `, [SENDER_ID, id, content, JSON.stringify({ broadcastId: 'pending-rescue-lt100-2026-11-11' })]);

    await query(`
      INSERT INTO dm_threads (user_a, user_b, last_message, last_message_at, unread_for_a, unread_for_b, last_message_id)
      VALUES (
        LEAST($1, $2), GREATEST($1, $2),
        LEFT($3, 100), NOW(),
        CASE WHEN LEAST($1, $2) = $1 THEN 0 ELSE 1 END,
        CASE WHEN LEAST($1, $2) = $1 THEN 1 ELSE 0 END,
        $4
      )
      ON CONFLICT (user_a, user_b) DO UPDATE SET
        last_message    = EXCLUDED.last_message,
        last_message_at = NOW(),
        last_message_id = EXCLUDED.last_message_id,
        unread_for_a    = dm_threads.unread_for_a + CASE WHEN dm_threads.user_a = $1 THEN 0 ELSE 1 END,
        unread_for_b    = dm_threads.unread_for_b + CASE WHEN dm_threads.user_a = $1 THEN 1 ELSE 0 END
    `, [SENDER_ID, id, content, dm.id]);

    console.log(`   ✓ dm ${dm.id} sent`);
  }

  console.log('\n═ done ═\n');
  process.exit(0);
}
main().catch((err) => { console.error('Fatal:', err); process.exit(1); });
