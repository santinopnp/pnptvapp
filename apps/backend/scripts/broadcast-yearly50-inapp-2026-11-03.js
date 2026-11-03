#!/usr/bin/env node
/**
 * 2026-11-03 — PRIME $50/year upsell blast to all non-PRIME users.
 * New campaign namespace — reaches full non-PRIME audience.
 *
 * Dry run : node script.js --dry-run
 * Live    : node script.js
 */
'use strict';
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

const DRY_RUN    = process.argv.includes('--dry-run');
const LIMIT_ARG  = process.argv.find(a => a.startsWith('--limit='));
const LIMIT      = LIMIT_ARG ? parseInt(LIMIT_ARG.split('=')[1], 10) : 0;

const CAMPAIGN   = 'yearly50-inapp-2026-11-03';
const SANTINO_ID = '8599671840';
const SENDER_ID  = '8552451957'; // PNPtv! News
const HERO_URL   = 'https://image.mux.com/hvwWH2du7Csy01YaTMtsc4XNxM3S8dJu63pOQ5PBhuFw/thumbnail.jpg?width=640&fit_mode=smartcrop&percentage=25';
const CTA_URL    = 'https://pnptv.app/yearly50';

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
    `Hey${n} — unlock a full year of PNPtv PRIME for just $50.\n\n` +
    `Every exclusive video, every live show, private sessions with your favorite creators — all unlocked for 12 months. One payment, done.\n\n` +
    `✅ All exclusive content\n` +
    `✅ Prime live shows + Main Stage\n` +
    `✅ Private creator sessions\n` +
    `✅ $50/year — less than $5/month\n\n` +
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

  // Force-include Santino first for QA
  const targets = [...audience];
  if (!targets.some(u => String(u.id) === SANTINO_ID)) {
    const { rows: s } = await query(
      `SELECT id, username, first_name FROM users WHERE id::text = $1`, [SANTINO_ID]
    );
    if (s.length) targets.unshift(s[0]);
  }

  console.log('══════════════════════════════════════════════════════════════');
  console.log('  PNPtv! — PRIME Annual $50 — 2026-11-03');
  console.log(`  Audience  : ${targets.length} users`);
  console.log(`  Campaign  : ${CAMPAIGN}`);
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
