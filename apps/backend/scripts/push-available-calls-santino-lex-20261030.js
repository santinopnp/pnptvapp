#!/usr/bin/env node
'use strict';

/**
 * push-available-calls-santino-lex-20261030.js
 *
 * Push notification — Santino & Lex available for private calls.
 *
 * Dry run:
 *   docker run --rm --network pnptvapp_pnptvapp_net \
 *     --env-file <(docker exec pnptv-bot printenv | grep -v '^HOME=\|^PATH=\|^HOSTNAME=') \
 *     -v /opt/pnptvapp:/app -w /app node:24-alpine \
 *     node apps/backend/scripts/push-available-calls-santino-lex-20261030.js --dry-run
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

const { query, initializePostgres }  = require(path.join(BACKEND, 'config/postgres'));
const PushNotificationService        = require(path.join(BACKEND, 'services/pushNotificationService'));

const DRY_RUN = process.argv.includes('--dry-run');

const PUSH = {
  title: '🔥 Santino & Lex are available',
  body:  'Book a private call right now — limited slots available.',
  url:   '/book-a-call',
  tag:   'available-calls-santino-lex-20261030',
};

async function main() {
  await initializePostgres();
  PushNotificationService.initialize();

  // Count subscribers for dry-run info
  const { rows: [{ count }] } = await query(
    `SELECT COUNT(DISTINCT user_id) FROM push_subscriptions`
  );

  console.log('══════════════════════════════════════════════════════════════');
  console.log('  PNPtv! — Santino & Lex available for calls');
  console.log(`  Push subscribers : ~${count}`);
  console.log(`  Title  : ${PUSH.title}`);
  console.log(`  Body   : ${PUSH.body}`);
  console.log(`  URL    : ${PUSH.url}`);
  console.log(`  Mode   : ${DRY_RUN ? 'DRY RUN' : '🚀 LIVE'}`);
  console.log('══════════════════════════════════════════════════════════════\n');

  if (DRY_RUN) {
    console.log('  DRY RUN — remove --dry-run to send.\n');
    process.exit(0);
  }

  const sent = await PushNotificationService.sendToAll(PUSH);
  console.log(`\n  Push sent to ${sent} subscribers.\n`);
  process.exit(0);
}

main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
