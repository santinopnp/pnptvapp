#!/usr/bin/env node
'use strict';
/**
 * broadcast-videopago-easypay-2026-10-25.js
 *
 * In-app DM to all active non-banned users showing the videopago.mp4
 * promo video — "Paying for PRIME is this easy."
 *
 * Audience : all active, non-banned, non-deleted users (~11,835)
 * Sender   : @pnptv system user 8552451957
 * Dedup    : Redis set  pnpapp:broadcast:dedup:videopago-easypay-2026-10-25  (72h TTL)
 *            + broadcast_dedup table
 *
 * Usage:
 *   --dry-run   show audience count + sample, no writes
 *   --limit=N   cap at N sends (testing)
 */

const path = require('path');
const fs   = require('fs');

const BACKEND = fs.existsSync(path.join(__dirname, '../config/postgres.js'))
  ? path.resolve(__dirname, '..')
  : '/app/apps/backend';
const NM_ROOT = fs.existsSync(path.join(BACKEND, 'node_modules/ioredis'))
  ? path.join(BACKEND, 'node_modules')
  : path.join(BACKEND, '../../node_modules');
const nm = (pkg) => require(path.join(NM_ROOT, pkg));

try { nm('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { nm('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query, initializePostgres } = require(path.join(BACKEND, 'config/postgres'));
const sendSystemDM                  = require(path.join(BACKEND, 'services/sendSystemDM'));

process.on('uncaughtException', (err) => {
  if (err.message?.includes('ECONNREFUSED') || err.message?.includes('Connection is closed')) return;
  console.error('Uncaught:', err.message); process.exit(1);
});

const DRY_RUN   = process.argv.includes('--dry-run');
const LIMIT_ARG = process.argv.find(a => a.startsWith('--limit='));
const LIMIT     = LIMIT_ARG ? parseInt(LIMIT_ARG.split('=')[1], 10) : 0;

const CAMPAIGN      = 'videopago-easypay-2026-10-25';
const DEDUP_KEY     = `pnpapp:broadcast:dedup:${CAMPAIGN}`;
const SYSTEM_SENDER = '8552451957';
const SANTINO_ID    = '8599671840';
const LEX_ID        = '8f5f4dd1-7bdb-4571-b026-e09d91113c91';

const MEDIA_URL       = 'https://pnptv.app/videopago.mp4';
const MEDIA_THUMB_URL = 'https://pnptv.app/videopago-thumb.jpg';

const DM_DELAY_MS = 80;
const BATCH_SIZE  = 200;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const COPY =
`Paying for PRIME is this easy. 👇

Tap, pick your plan, done. No long forms. No bank calls. Just tap and you're in.

👉 https://pnptv.app/subscribe

— PNPtv!`;

async function main() {
  console.log('\n══════════════════════════════════════════════════════');
  console.log(' videopago easypay broadcast — 2026-10-25');
  console.log('══════════════════════════════════════════════════════');
  console.log(` Sender  : ${SYSTEM_SENDER} (@pnptv)`);
  console.log(` Campaign: ${CAMPAIGN}`);
  console.log(` Video   : ${MEDIA_URL}`);
  if (DRY_RUN) console.log(' MODE    : DRY RUN — nothing will be written\n');
  if (LIMIT)   console.log(` LIMIT   : ${LIMIT} sends\n`);

  await initializePostgres();

  const Redis = nm('ioredis');
  const redis = new Redis(process.env.REDIS_URL || process.env.REDIS_URI || 'redis://redis-pnptv:6379', {
    lazyConnect: true, maxRetriesPerRequest: 3,
  });
  await redis.connect().catch(() => {});

  // ── Audience: all active non-banned users ─────────────────────────────────
  const { rows: users } = await query(`
    SELECT id, COALESCE(language, 'en') AS language
      FROM users
     WHERE deleted_at IS NULL
       AND tier != 'banned'
       AND is_active = true
       AND NOT EXISTS (
         SELECT 1 FROM broadcast_dedup
          WHERE user_id = id::text
            AND batch_id LIKE '${CAMPAIGN}%'
       )
     ORDER BY id
  `);

  // Force QA recipients first (prepend if not already in list)
  const forceIds = [SANTINO_ID, LEX_ID];
  const userIds  = new Set(users.map(u => String(u.id)));
  const forceRows = forceIds
    .filter(id => !userIds.has(id))
    .map(id => ({ id, language: 'en' }));
  const audience = [...forceRows, ...users];

  console.log(`\n Audience  : ${audience.length.toLocaleString()} users (${forceRows.length} force-prepended)`);
  console.log(` Sample copy:\n─────────────────────\n${COPY}\n─────────────────────`);
  console.log(` Media: ${MEDIA_URL}`);
  console.log(` Thumb: ${MEDIA_THUMB_URL}\n`);

  if (DRY_RUN) {
    console.log(' Dry run complete. Exiting.\n');
    await redis.quit().catch(() => {});
    process.exit(0);
  }

  let sent = 0, skipped = 0, errors = 0;
  const limited = LIMIT > 0 ? audience.slice(0, LIMIT) : audience;

  for (const u of limited) {
    const uid = String(u.id);

    // Redis dedup check
    const already = await redis.sismember(DEDUP_KEY, uid);
    if (already) { skipped++; continue; }

    try {
      await sendSystemDM(SYSTEM_SENDER, uid, COPY, query, {
        mediaUrl:      MEDIA_URL,
        mediaType:     'video',
        mediaThumbUrl: MEDIA_THUMB_URL,
      });

      // Mark sent in Redis + DB
      await redis.sadd(DEDUP_KEY, uid);
      await query(
        `INSERT INTO broadcast_dedup (batch_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [CAMPAIGN, uid]
      );

      sent++;
      if (sent % BATCH_SIZE === 0) {
        console.log(` ✓ ${sent.toLocaleString()} sent  (skipped: ${skipped}  errors: ${errors})`);
      }
    } catch (err) {
      errors++;
      console.error(` ✗ uid=${uid}  ${err.message}`);
    }

    await sleep(DM_DELAY_MS);
  }

  await redis.expire(DEDUP_KEY, 72 * 3600);
  await redis.quit().catch(() => {});

  console.log('\n══════════════════════════════════════════════════════');
  console.log(` DONE — sent: ${sent.toLocaleString()}  skipped: ${skipped}  errors: ${errors}`);
  console.log('══════════════════════════════════════════════════════\n');
  process.exit(errors > 10 ? 1 : 0);
}

main().catch((err) => { console.error('Fatal:', err.message); process.exit(1); });
