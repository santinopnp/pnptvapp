#!/usr/bin/env node
'use strict';

/**
 * broadcast-yearly50-push-3day.js
 *
 * Web push broadcast promoting the $50/year PRIME plan.
 * Run once per day for 3 days (Oct 24–26 2026).
 * Campaign ID is date-scoped so each day is independent.
 *
 * Audience : all non-PRIME, non-banned, non-deleted users with push subscriptions (~646)
 * Dedup    : broadcast_dedup batch_id = 'yearly50-push-YYYYMMDD'
 *
 * Dry run:
 *   docker run --rm --network pnptvapp_pnptvapp_net \
 *     --env-file <(docker exec pnptv-bot printenv | grep -v '^HOME=\|^PATH=\|^HOSTNAME=') \
 *     -v /opt/pnptvapp:/app -w /app node:24-alpine \
 *     node apps/backend/scripts/broadcast-yearly50-push-3day.js --dry-run
 *
 * Live:
 *   docker run --rm --network pnptvapp_pnptvapp_net \
 *     --env-file <(docker exec pnptv-bot printenv | grep -v '^HOME=\|^PATH=\|^HOSTNAME=') \
 *     -v /opt/pnptvapp:/app -w /app node:24-alpine \
 *     node apps/backend/scripts/broadcast-yearly50-push-3day.js
 */

const path = require('path');
const fs   = require('fs');

const BACKEND = fs.existsSync(path.join(__dirname, '../config/postgres.js'))
  ? path.resolve(__dirname, '..')
  : '/app/apps/backend';
const NM_ROOT = fs.existsSync(path.join(BACKEND, 'node_modules/dotenv'))
  ? path.join(BACKEND, 'node_modules')
  : path.join(BACKEND, '../../node_modules');
const nm = (pkg) => require(path.join(NM_ROOT, pkg));

try { nm('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { nm('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query, initializePostgres }   = require(path.join(BACKEND, 'config/postgres'));
const PushNotificationService         = require(path.join(BACKEND, 'services/pushNotificationService'));

const DRY_RUN   = process.argv.includes('--dry-run');
const LIMIT_ARG = process.argv.find(a => a.startsWith('--limit='));
const LIMIT     = LIMIT_ARG ? parseInt(LIMIT_ARG.split('=')[1], 10) : 0;

const today    = new Date().toISOString().slice(0, 10).replace(/-/g, '');
const CAMPAIGN = `yearly50-push-${today}`;

const PUSH_COMMON = {
  icon:  '/icon-192.png',
  image: 'https://pnptv.app/broadcast/yearly50_thumb.jpg',
  tag:   CAMPAIGN,
  url:   '/yearly50',
};

const PUSH_EN = {
  title: '💎 PRIME for $50/year',
  body:  'Full year of PRIME — one payment, no recurring charges. Tap to unlock.',
};

const PUSH_ES = {
  title: '💎 PRIME por $50/año',
  body:  'Un año completo de PRIME — un solo pago, sin cobros recurrentes. Toca para acceder.',
};

async function loadTargets() {
  const { rows } = await query(`
    SELECT DISTINCT ON (u.id)
      u.id::text AS user_id,
      CASE WHEN LOWER(COALESCE(u.language,'en')) LIKE 'es%' THEN 'es' ELSE 'en' END AS lang
    FROM users u
    JOIN push_subscriptions ps ON ps.user_id = u.id
    WHERE COALESCE(u.is_deleted, false) = false
      AND UPPER(COALESCE(u.tier,'free')) NOT IN ('PRIME','BANNED')
    ORDER BY u.id
    ${LIMIT ? `LIMIT ${LIMIT}` : ''}
  `);
  return rows;
}

async function filterUnsent(rows) {
  if (rows.length === 0) return rows;
  const { rows: already } = await query(
    `SELECT user_id::text FROM broadcast_dedup WHERE batch_id = $1 AND user_id = ANY($2::text[])`,
    [CAMPAIGN, rows.map(r => r.user_id)]
  );
  const done = new Set(already.map(r => r.user_id));
  return rows.filter(r => !done.has(r.user_id));
}

async function recordSent(userIds) {
  if (userIds.length === 0) return;
  const values = userIds.map((_, i) => `($1, $${i + 2})`).join(', ');
  await query(
    `INSERT INTO broadcast_dedup (batch_id, user_id) VALUES ${values} ON CONFLICT DO NOTHING`,
    [CAMPAIGN, ...userIds]
  );
}

async function main() {
  await initializePostgres();
  PushNotificationService.initialize();

  const all = await loadTargets();
  const targets = await filterUnsent(all);

  const esTargets = targets.filter(u => u.lang === 'es');
  const enTargets = targets.filter(u => u.lang === 'en');

  console.log('══════════════════════════════════════════════════════════════');
  console.log('  PNPtv! — PRIME Annual $50 — Web Push — ' + today);
  console.log(`  Subscribed non-PRIME : ${all.length}`);
  console.log(`  After dedup          : ${targets.length}  (EN: ${enTargets.length}  ES: ${esTargets.length})`);
  console.log(`  Campaign             : ${CAMPAIGN}`);
  console.log(`  Mode                 : ${DRY_RUN ? 'DRY RUN' : '🚀 LIVE'}`);
  console.log('══════════════════════════════════════════════════════════════\n');

  if (DRY_RUN) {
    console.log('  EN payload:', { ...PUSH_COMMON, ...PUSH_EN });
    console.log('  ES payload:', { ...PUSH_COMMON, ...PUSH_ES });
    console.log(`\n  DRY RUN — would push to ${targets.length} users. Remove --dry-run to send.\n`);
    process.exit(0);
  }

  if (targets.length === 0) {
    console.log('  All already sent for today — done.\n');
    process.exit(0);
  }

  let enDelivered = 0, esDelivered = 0;

  if (enTargets.length > 0) {
    const ids = enTargets.map(u => u.user_id);
    try {
      enDelivered = await PushNotificationService.sendToUsers(ids, { ...PUSH_COMMON, ...PUSH_EN });
      console.log(`  [PUSH EN] delivered=${enDelivered}/${ids.length}`);
      await recordSent(ids);
    } catch (err) {
      console.error(`  [PUSH EN] FAILED: ${err.message}`);
    }
  }

  if (esTargets.length > 0) {
    const ids = esTargets.map(u => u.user_id);
    try {
      esDelivered = await PushNotificationService.sendToUsers(ids, { ...PUSH_COMMON, ...PUSH_ES });
      console.log(`  [PUSH ES] delivered=${esDelivered}/${ids.length}`);
      await recordSent(ids);
    } catch (err) {
      console.error(`  [PUSH ES] FAILED: ${err.message}`);
    }
  }

  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(`  EN delivered : ${enDelivered}  (of ${enTargets.length})`);
  console.log(`  ES delivered : ${esDelivered}  (of ${esTargets.length})`);
  console.log(`  Total        : ${enDelivered + esDelivered}`);
  console.log('══════════════════════════════════════════════════════════════\n');
}

main().then(() => process.exit(0)).catch(err => { console.error('Fatal:', err.message); process.exit(1); });
