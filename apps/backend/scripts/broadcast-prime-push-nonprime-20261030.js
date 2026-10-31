#!/usr/bin/env node
'use strict';

/**
 * broadcast-prime-push-nonprime-20261030.js
 * Web push for MONTH15 promo targeting users WITHOUT an active PRIME entitlement.
 * RUN: node /app/apps/backend/scripts/broadcast-prime-push-nonprime-20261030.js [--dry-run]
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

const { initializePostgres, query } = require(path.join(BACKEND, 'config/postgres'));
const PushService = require(path.join(BACKEND, 'services/pushNotificationService'));

const DRY_RUN = process.argv.includes('--dry-run');
const SANTINO_ID = '8599671840';

const PAYLOAD = {
  title: 'Full PRIME access — just $15 this month',
  body:  'Exclusive content, live calls & creator perks. Code MONTH15 · Expires tomorrow.',
  url:   'https://pnptv.app/subscribe?promo=MONTH15',
  icon:  'https://pnptv.app/icon-192.png',
  tag:   'prime-promo-month15-20261030',
};

async function main() {
  await initializePostgres();
  await PushService.initialize();

  // All push subscribers who do NOT have an active PRIME entitlement
  const { rows } = await query(
    `SELECT DISTINCT ps.user_id
       FROM push_subscriptions ps
       JOIN users u ON u.id = ps.user_id
      WHERE u.deleted_at IS NULL
        AND u.tier != 'banned'
        AND NOT EXISTS (
              SELECT 1
                FROM user_entitlements ue
               WHERE ue.user_id = u.id
                 AND ue.add_on_id = 'prime'
                 AND (ue.expires_at IS NULL OR ue.expires_at > NOW())
                 AND ue.is_consumed = false
            )`
  );

  // Force-include Santino so he can verify what users see
  const userIdSet = new Set(rows.map(r => r.user_id));
  userIdSet.add(SANTINO_ID);
  const userIds = Array.from(userIdSet);

  console.log(`\nPayload:\n${JSON.stringify(PAYLOAD, null, 2)}`);
  console.log(`\nAudience: ${rows.length} non-prime subscribers (+1 Santino preview) = ${userIds.length} total`);

  if (DRY_RUN) {
    console.log('\nDRY RUN — no notifications sent. Remove --dry-run to send.\n');
    process.exit(0);
  }

  const sent = await PushService.sendToUsers(userIds, PAYLOAD);
  console.log(`\nDone. Sent: ${sent} / ${userIds.length} push subscriptions reached.`);
  process.exit(0);
}

main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
