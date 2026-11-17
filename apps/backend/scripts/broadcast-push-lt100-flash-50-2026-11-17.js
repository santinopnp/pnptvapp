#!/usr/bin/env node
'use strict';
/**
 * broadcast-push-lt100-flash-50-2026-11-17.js
 *
 * Push notification for the lt100 flash — paired with the DM v2 resend
 * (broadcast-lt100-flash-50-v2-2026-11-17.js).
 *
 * Fires to all users with an active web-push subscription. PushService
 * filters already-lifetime users server-side when sendToAll is called —
 * but if it doesn't, the landing page itself gates the deal properly.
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
const PushService            = require(path.join(BACKEND, 'services/pushNotificationService'));

const DRY_RUN = process.argv.includes('--dry-run');

async function main() {
  await initializePostgres();
  const payload = {
    title: '⚡ Lifetime PRIME $50 — flash',
    body:  '50% off. 10 spots. Santino & Lex’s full library, yours forever. Tap to claim.',
    url:   'https://pnptv.app/lifetime50',
    icon:  'https://pnptv.app/app-icon-192.png',
  };
  console.log('Push payload:', JSON.stringify(payload, null, 2));
  if (DRY_RUN) { console.log('(dry run — not sending)'); process.exit(0); }
  const result = await PushService.sendToAll(payload);
  console.log('Push result:', JSON.stringify(result));
  process.exit(0);
}
main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
