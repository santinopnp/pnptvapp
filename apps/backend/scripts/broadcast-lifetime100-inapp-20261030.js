#!/usr/bin/env node
'use strict';

/**
 * broadcast-lifetime100-inapp-20261030.js
 *
 * Oct 30 close-sales blast — lifetime100 has NEVER been DM'd before.
 * Lead with lifetime (novel), yearly50 as accessible fallback.
 *
 * Audience : all non-PRIME, non-banned, non-deleted active users
 *            + Santino force-included first for QA
 * Channel  : in-app DM only
 * Sender   : PNPLATINOBOY (Lex)
 * Dedup    : broadcast_dedup LIKE 'lifetime100-inapp-20261030%'
 *
 * Dry run:
 *   docker run --rm --network pnptvapp_pnptvapp_net \
 *     --env-file <(docker exec pnptv-bot printenv | grep -v '^HOME=\|^PATH=\|^HOSTNAME=') \
 *     -v /opt/pnptvapp:/app -w /app node:24-alpine \
 *     node apps/backend/scripts/broadcast-lifetime100-inapp-20261030.js --dry-run
 *
 * Live:
 *   docker run --rm --network pnptvapp_pnptvapp_net \
 *     --env-file <(docker exec pnptv-bot printenv | grep -v '^HOME=\|^PATH=\|^HOSTNAME=') \
 *     -v /opt/pnptvapp:/app -w /app node:24-alpine \
 *     node apps/backend/scripts/broadcast-lifetime100-inapp-20261030.js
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

const CAMPAIGN      = 'lifetime100-inapp-20261030-v2';
const SANTINO_ID    = '8599671840';
const SENDER_ID     = '8f5f4dd1-7bdb-4571-b026-e09d91113c91'; // PNPLATINOBOY (Lex)
const HERO_URL      = 'https://pnptv.app/uploads/covers/8f5f4dd1-7bdb-4571-b026-e09d91113c91-1789977372434.webp';
const CTA_LIFETIME  = 'https://pnptv.app/lifetime100';
const CTA_YEARLY    = 'https://pnptv.app/yearly50';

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
    `Hey${n} — today you can own PRIME forever.\n\n` +
    `🔥 Lifetime PRIME — $100. One payment. Never expires.\n` +
    `Every exclusive video, every live show, private sessions — yours for life.\n` +
    `👉 ${CTA_LIFETIME}\n\n` +
    `Or lock in a full year for $50:\n` +
    `👉 ${CTA_YEARLY}\n\n` +
    `Both deals close today.\n\n` +
    `— PNPtv! News`
  );
}

async function main() {
  await initializePostgres();

  const { rows: audience } = await query(`
    SELECT id, username, first_name
    FROM users
    WHERE COALESCE(is_deleted, false) = false
      AND is_active = true
      AND UPPER(COALESCE(tier,'free')) NOT IN ('PRIME','BANNED')
    ORDER BY id
    ${LIMIT ? `LIMIT ${LIMIT}` : ''}
  `);

  // Force-include Santino first for QA
  const targets = [...audience];
  if (!targets.some(u => String(u.id) === SANTINO_ID)) {
    const { rows: s } = await query(
      `SELECT id, username, first_name FROM users WHERE id::text = $1`, [SANTINO_ID]
    );
    if (s.length) targets.unshift(s[0]);
  }

  console.log('══════════════════════════════════════════════════════════════');
  console.log('  PNPtv! — Lifetime $100 + Annual $50 — 2026-10-30');
  console.log(`  Audience  : ${targets.length} users`);
  console.log(`  Campaign  : ${CAMPAIGN}`);
  console.log(`  Sender    : PNPLATINOBOY (Lex)`);
  console.log(`  Mode      : ${DRY_RUN ? 'DRY RUN' : '🚀 LIVE'}`);
  console.log('══════════════════════════════════════════════════════════════\n');

  if (DRY_RUN) {
    const sample = targets.slice(0, 3);
    for (const u of sample) {
      const name = pickName(u);
      console.log(`  [${u.id}] ${u.username || '(no username)'}`);
      console.log(dmText(name));
      console.log('---');
    }
    console.log(`\n  DRY RUN — would DM ${targets.length} users. Remove --dry-run to send.\n`);
    process.exit(0);
  }

  let sent = 0, failed = 0, skipped = 0;

  for (const u of targets) {
    const { rows: already } = await query(
      `SELECT 1 FROM broadcast_dedup WHERE batch_id LIKE $1 AND user_id = $2`,
      [`lifetime100-inapp-20261030-v2%`, u.id]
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
