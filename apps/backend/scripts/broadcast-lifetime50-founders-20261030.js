#!/usr/bin/env node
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

const DRY_RUN   = process.argv.includes('--dry-run');
const LIMIT_ARG = process.argv.find(a => a.startsWith('--limit='));
const LIMIT     = LIMIT_ARG ? parseInt(LIMIT_ARG.split('=')[1], 10) : 0;

const CAMPAIGN   = 'lifetime50-founders-20261030';
const SANTINO_ID = '8599671840';
const SENDER_ID  = '8552451957';
const HERO_URL   = 'https://pnptv.app/uploads/covers/8599671840-1791600027683.webp';
const CTA_URL    = 'https://pnptv.app/lifetime100';
const DM_DELAY_MS = 80;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const CACHE_FILE = '/cache/lifetime50-founders-20261030.json';
function assertCacheWritable() {
  try {
    fs.writeFileSync(CACHE_FILE + '_lock', Date.now().toString());
    fs.unlinkSync(CACHE_FILE + '_lock');
  } catch (e) {
    console.error(`✗ Cache not writable at ${CACHE_FILE}: ${e.message}`);
    process.exit(1);
  }
}

function pickName(u) {
  const raw = String(u.first_name || '').trim().replace(/[^\p{L}\p{N}\s]/gu, '').trim();
  if (raw && raw.length >= 2 && !/^\d+$/.test(raw)) return raw.split(/[\s:,]/)[0];
  return u.username || null;
}

function dmEN(name) {
  const n = name ? ` ${name}` : '';
  return (
    `🔥 Hey${n} — Founders price just dropped.\n\n` +
    `Lifetime PRIME access for $50. One hour only.\n\n` +
    `All features. Forever. No recurring charges. Lock it in before it's gone.\n\n` +
    `👉 ${CTA_URL}\n\n` +
    `— PNPtv! News`
  );
}

function dmES(name) {
  const n = name ? ` ${name}` : '';
  return (
    `🔥 Hey${n} — precio fundadores acaba de bajar.\n\n` +
    `Acceso PRIME de por vida por $50. Solo una hora.\n\n` +
    `Todo el acceso. Para siempre. Sin cobros recurrentes. Asegúralo antes de que se acabe.\n\n` +
    `👉 ${CTA_URL}\n\n` +
    `— PNPtv! News`
  );
}

async function main() {
  assertCacheWritable();
  await initializePostgres();

  const { rows: audience } = await query(`
    SELECT u.id, u.username, u.first_name, u.language
    FROM users u
    WHERE COALESCE(u.is_deleted, false) = false
      AND u.is_active = true
      AND UPPER(COALESCE(u.tier,'free')) != 'BANNED'
      AND NOT EXISTS (
        SELECT 1 FROM user_entitlements ue
        WHERE ue.user_id = u.id::text AND ue.is_lifetime = true
      )
    ORDER BY u.id
    ${LIMIT ? `LIMIT ${LIMIT}` : ''}
  `);

  const targets = [...audience];
  if (!targets.some(u => String(u.id) === SANTINO_ID)) {
    const { rows: s } = await query(
      `SELECT id, username, first_name, language FROM users WHERE id::text = $1`, [SANTINO_ID]
    );
    if (s.length) targets.unshift(s[0]);
  }

  console.log('══════════════════════════════════════════════════════════════');
  console.log('  PNPtv! — Lifetime Founders $50 — 2026-10-30');
  console.log(`  Audience  : ${targets.length} users (non-lifetime)`);
  console.log(`  Campaign  : ${CAMPAIGN}`);
  console.log(`  Sender    : PNPtv! News (${SENDER_ID})`);
  console.log(`  Mode      : ${DRY_RUN ? 'DRY RUN' : '🚀 LIVE'}`);
  console.log('══════════════════════════════════════════════════════════════\n');

  if (DRY_RUN) {
    const sample = targets.slice(0, 3);
    for (const u of sample) {
      const name = pickName(u);
      const lang = (u.language || 'en').toLowerCase().startsWith('es') ? 'es' : 'en';
      console.log(`  [${u.id}] ${u.username || '(no username)'} | lang=${lang}`);
      console.log(lang === 'es' ? dmES(name) : dmEN(name));
      console.log('---');
    }
    console.log(`\n  DRY RUN — would DM ${targets.length} users. Remove --dry-run to send.\n`);
    process.exit(0);
  }

  let sent = 0, failed = 0, skipped = 0;
  for (const u of targets) {
    const { rows: already } = await query(
      `SELECT 1 FROM broadcast_dedup WHERE batch_id LIKE $1 AND user_id = $2`,
      [`${CAMPAIGN}%`, u.id]
    );
    if (already.length > 0) { skipped++; continue; }

    const name = pickName(u);
    const lang = (u.language || 'en').toLowerCase().startsWith('es') ? 'es' : 'en';
    const text = lang === 'es' ? dmES(name) : dmEN(name);

    try {
      await sendSystemDM(SENDER_ID, String(u.id), text, query, { mediaUrl: HERO_URL, mediaType: 'image' });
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
