#!/usr/bin/env node
'use strict';

/**
 * broadcast-push-lifetime100-promo-recurring.js
 *
 * Push notification promoting Lifetime PRIME at $100.
 * Runs once per day (called from run-lifetime100-promo.sh at noon UTC).
 *
 * docker run --rm --network pnptvapp_pnptvapp_net \
 *   -e NODE_ENV=production \
 *   -e POSTGRES_HOST=pg-pnptv -e POSTGRES_PORT=5432 \
 *   -e POSTGRES_DATABASE=pnptvbot -e POSTGRES_USER=pnptvbot \
 *   -e POSTGRES_PASSWORD=... -e POSTGRES_SSL=false \
 *   -e VAPID_PUBLIC_KEY=... -e VAPID_PRIVATE_KEY=... -e VAPID_SUBJECT=... \
 *   -v /opt/pnptvapp:/app \
 *   pnptv-bot:latest \
 *   node /app/apps/backend/scripts/broadcast-push-lifetime100-promo-recurring.js [--dry-run]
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
    title: '💎 Lifetime PRIME — $100',
    body:  'One payment, forever. Santino\'s full library, every drop — lock it in now.',
    url:   'https://pnptv.app/lifetime100',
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
