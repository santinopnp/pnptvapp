#!/usr/bin/env node
'use strict';

/**
 * broadcast-push-available-for-calls-2026-11-10.js
 * Push notification announcing Santino, Lex, and Diego are available for calls.
 *
 * docker run --rm --network pnptvapp_pnptvapp_net \
 *   -e NODE_ENV=production \
 *   -e POSTGRES_HOST=pg-pnptv -e POSTGRES_PORT=5432 \
 *   -e POSTGRES_DATABASE=pnptvbot -e POSTGRES_USER=pnptvbot \
 *   -e POSTGRES_PASSWORD=... -e POSTGRES_SSL=false \
 *   -e VAPID_PUBLIC_KEY=... -e VAPID_PRIVATE_KEY=... -e VAPID_SUBJECT=... \
 *   -v /opt/pnptvapp:/app \
 *   pnptv-bot:latest \
 *   node /app/apps/backend/scripts/broadcast-push-available-for-calls-2026-11-10.js [--dry-run]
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

const { initializePostgres } = require(path.join(BACKEND, 'config/postgres'));
const PushService = require(path.join(BACKEND, 'services/pushNotificationService'));

const DRY_RUN = process.argv.includes('--dry-run');

async function main() {
  await initializePostgres();

  const payload = {
    title: '📞 Available for calls now',
    body:  'Santino, Lex & Diego are available. Book your call on PNPtv!',
    url:   'https://pnptv.app/live',
    icon:  'https://pnptv.app/app-icon-192.png',
  };

  console.log('Push payload:', JSON.stringify(payload, null, 2));

  if (DRY_RUN) {
    console.log('\nDRY RUN — would send to all active push subscribers. Remove --dry-run to send.\n');
    process.exit(0);
  }

  const result = await PushService.sendToAll(payload);
  console.log('Push result:', result);
  process.exit(0);
}

main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
