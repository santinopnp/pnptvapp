#!/usr/bin/env node
'use strict';

/**
 * broadcast-failed-checkout-outreach-2026-11-08.js
 *
 * Personal DM from @SantinoFurioso to users who attempted a payment
 * in the last 7 days but never completed it.
 * ~8 targets.
 *
 * Fire via isolated docker run — never docker exec pnptv-bot.
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');

try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));

const DRY_RUN      = process.argv.includes('--dry-run');
const SENDER_ID    = '8599671840'; // @SantinoFurioso
const BROADCAST_ID = 'failed-checkout-outreach-2026-11-08';
const BATCH_SIZE   = 200;

const MESSAGE = `Ey papi, how are you? 🫶

Are you having issues buying your subscription? I want to make sure you get in.

Hit me back and I'll help you sort it out 👇
https://pnptv.app/lifetime100

— Santino`;

// All users who had a failed_unconfirmed payment in the last 7 days
const AUDIENCE_SQL = `
  SELECT DISTINCT ON (cp.pnptv_user_id)
         cp.pnptv_user_id AS id,
         COALESCE(u.language, 'en') AS language
    FROM checkout_payments cp
    LEFT JOIN users u ON u.id::text = cp.pnptv_user_id::text
   WHERE cp.status = 'failed_unconfirmed'
     AND cp.created_at > NOW() - INTERVAL '7 days'
     AND cp.pnptv_user_id IS NOT NULL
     AND cp.pnptv_user_id != $1
   ORDER BY cp.pnptv_user_id, cp.amount_usd DESC
`;

async function main() {
  console.log(`\n═ broadcast — ${BROADCAST_ID} ═`);
  console.log(` Sender: ${SENDER_ID} (@SantinoFurioso)`);
  if (DRY_RUN) console.log(' MODE: DRY RUN\n');

  const { rows: users } = await query(AUDIENCE_SQL, [SENDER_ID]);

  // Dedup: skip anyone already messaged under this campaign
  const { rows: alreadyRows } = await query(`
    SELECT recipient_id FROM direct_messages
     WHERE sender_id = $1
       AND meta->>'broadcastId' LIKE $2
  `, [SENDER_ID, `${BROADCAST_ID}%`]);
  const alreadySent = new Set(alreadyRows.map(r => r.recipient_id));

  const targets = users.filter(u => !alreadySent.has(u.id));

  console.log(`   Eligible: ${users.length} · already sent: ${alreadySent.size} · new: ${targets.length}`);

  if (DRY_RUN) {
    console.log('\n── Message ──\n' + MESSAGE + '\n');
    console.log('Recipients:', users.map(u => u.id).join(', '));
    process.exit(0);
  }
  if (!targets.length) { console.log('nothing to send'); process.exit(0); }

  const meta = JSON.stringify({ broadcastId: BROADCAST_ID });
  const ids   = targets.map(u => u.id);

  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const batch = ids.slice(i, i + BATCH_SIZE);

    const { rows: ins } = await query(`
      INSERT INTO direct_messages (sender_id, recipient_id, content, meta)
      SELECT $1, t.id, $2, $3::jsonb
        FROM unnest($4::text[]) AS t(id)
      RETURNING id, recipient_id
    `, [SENDER_ID, MESSAGE, meta, batch]);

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
    `, [SENDER_ID, MESSAGE, ins.map(r => r.id), ins.map(r => r.recipient_id)]);
  }

  console.log(`\n═ done — ${targets.length} DMs sent ═\n`);
  process.exit(0);
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
