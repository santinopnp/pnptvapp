#!/usr/bin/env node
'use strict';

/**
 * broadcast-subscribe-inapp-20261028.js
 *
 * PRIME subscription promo blast — /subscribe page.
 * Emphasizes plans starting at $14.99/mo and $50/year.
 *
 * Audience : all non-PRIME, non-banned, non-deleted users
 *            + Santino force-included first for QA
 * Channel  : in-app DM only
 * Sender   : PNPtv! News (8552451957)
 * Hero     : Santino cover
 * Dedup    : broadcast_dedup LIKE 'subscribe-inapp-20261028%'
 *
 * Dry run:
 *   docker run --rm --network pnptvapp_pnptvapp_net \
 *     --env-file <(docker exec pnptv-bot printenv | grep -v '^HOME=\|^PATH=\|^HOSTNAME=') \
 *     -v /opt/pnptvapp:/app -w /app node:24-alpine \
 *     node apps/backend/scripts/broadcast-subscribe-inapp-20261028.js --dry-run
 *
 * Live:
 *   docker run --rm --network pnptvapp_pnptvapp_net \
 *     --env-file <(docker exec pnptv-bot printenv | grep -v '^HOME=\|^PATH=\|^HOSTNAME=') \
 *     -v /opt/pnptvapp:/app -w /app node:24-alpine \
 *     node apps/backend/scripts/broadcast-subscribe-inapp-20261028.js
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

const { query, initializePostgres } = require(path.join(BACKEND, 'config/postgres'));
const sendSystemDM                  = require(path.join(BACKEND, 'services/sendSystemDM'));

process.on('uncaughtException', (err) => {
  if (err.message?.includes('ECONNREFUSED') || err.message?.includes('Connection is closed')) return;
  console.error('Uncaught:', err.message); process.exit(1);
});

const DRY_RUN   = process.argv.includes('--dry-run');
const LIMIT_ARG = process.argv.find(a => a.startsWith('--limit='));
const LIMIT     = LIMIT_ARG ? parseInt(LIMIT_ARG.split('=')[1], 10) : 0;

const CAMPAIGN   = 'subscribe-inapp-20261028';
const SANTINO_ID = '8599671840';
const SENDER_ID  = '8552451957'; // PNPtv! News
const HERO_URL   = 'https://pnptv.app/uploads/covers/8599671840-1791600027683.webp';
const CTA_URL    = 'https://pnptv.app/subscribe';

const DM_DELAY_MS = 80;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function pickName(u) {
  const raw = String(u.first_name || '').trim().replace(/[^\p{L}\p{N}\s]/gu, '').trim();
  if (raw && raw.length >= 2 && !/^\d+$/.test(raw)) return raw.split(/[\s:,]/)[0];
  return u.username || null;
}

function dmText(name) {
  const n = name ? ` ${name}` : '';
  return (
    `🔥 Hey${n} — PRIME access starts at just $14.99/mo.\n\n` +
    `Unlock every exclusive video, every live show, and private sessions with the creators you want — starting today.\n\n` +
    `💥 Plans:\n` +
    `• Monthly — $14.99/mo\n` +
    `• Annual — $50/year (less than $5/mo)\n\n` +
    `✅ All exclusive content, instant access\n` +
    `✅ Prime Channel + live shows\n` +
    `✅ Private sessions, no limits\n\n` +
    `👉 ${CTA_URL}\n\n` +
    `— PNPtv!`
  );
}

async function main() {
  await initializePostgres();

  const { rows: audience } = await query(`
    SELECT id, username, first_name
    FROM users
    WHERE COALESCE(is_deleted, false) = false
      AND UPPER(COALESCE(tier,'free')) NOT IN ('PRIME','BANNED')
    ORDER BY id
    ${LIMIT ? `LIMIT ${LIMIT}` : ''}
  `);

  const targets = [...audience];
  if (!targets.some(u => String(u.id) === SANTINO_ID)) {
    const { rows: s } = await query(
      `SELECT id, username, first_name FROM users WHERE id::text = $1`, [SANTINO_ID]
    );
    if (s.length) targets.unshift(s[0]);
  }

  console.log('══════════════════════════════════════════════════════════════');
  console.log('  PNPtv! — PRIME from $14.99/mo · $50/yr — 2026-10-28');
  console.log(`  Audience  : ${targets.length} users`);
  console.log(`  Campaign  : ${CAMPAIGN}`);
  console.log(`  Hero      : Santino`);
  console.log(`  Mode      : ${DRY_RUN ? 'DRY RUN' : '🚀 LIVE'}`);
  console.log('══════════════════════════════════════════════════════════════\n');

  if (DRY_RUN) {
    const sample = targets.slice(0, 3);
    for (const u of sample) {
      const name = pickName(u);
      console.log(`  [${u.id}] ${u.username || '(no username)'}`);
      console.log(dmText(name));
      console.log('');
    }
    console.log(`  DRY RUN — would DM ${targets.length} users. Remove --dry-run to send.\n`);
    process.exit(0);
  }

  let sent = 0, failed = 0, skipped = 0;

  for (const u of targets) {
    const { rows: already } = await query(
      `SELECT 1 FROM broadcast_dedup WHERE batch_id LIKE $1 AND user_id = $2`,
      [CAMPAIGN + '%', u.id]
    );
    if (already.length > 0) { skipped++; continue; }

    const name = pickName(u);
    try {
      await sendSystemDM(
        SENDER_ID,
        String(u.id),
        dmText(name),
        query,
        { mediaUrl: HERO_URL, mediaType: 'image' }
      );
      await query(
        `INSERT INTO broadcast_dedup (batch_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [CAMPAIGN, u.id]
      );
      sent++;
      if (sent % 500 === 0) console.log(`  … ${sent} sent`);
    } catch (err) {
      console.error(`  ✗ ${u.id} ${u.username || ''}: ${err.message}`);
      failed++;
    }
    await sleep(DM_DELAY_MS);
  }

  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(`  Sent    : ${sent}`);
  console.log(`  Failed  : ${failed}`);
  console.log(`  Skipped : ${skipped}`);
  console.log('══════════════════════════════════════════════════════════════\n');
  process.exit(failed > 50 ? 1 : 0);
}

main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
