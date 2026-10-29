#!/usr/bin/env node
'use strict';

/**
 * broadcast-mainstage-back-20261029.js
 *
 * In-app DM from SantinoFurioso to ALL active users.
 * Bilingual (EN/ES by user.language).
 * Apologizes for main stage downtime, announces it's back,
 * and encourages donations via pnptv.app/donate.
 *
 * RUN IN DEDICATED CONTAINER:
 *   docker run --rm \
 *     --network pnptvapp_default \
 *     -v /opt/pnptvapp:/app \
 *     -v /opt/pnptvapp/.broadcast-cache:/cache \
 *     $(docker inspect pnptv-bot --format='{{range .Config.Env}}-e {{.}} {{end}}') \
 *     node:20-alpine \
 *     node /app/apps/backend/scripts/broadcast-mainstage-back-20261029.js --dry-run
 *
 * Remove --dry-run to send live.
 * Add --limit=N to cap audience size.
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

const CAMPAIGN   = 'mainstage-back-20261029';
const SANTINO_ID = '8599671840';           // SantinoFurioso — also the sender
const HERO_URL   = 'https://pnptv.app/uploads/covers/8599671840-1791600027683.webp';
const CTA_URL    = 'https://pnptv.app/donate';

const DM_DELAY_MS = 80;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Verify the dedup cache file is writable before sending a single DM
const CACHE_FILE = '/cache/mainstage-back-20261029.json';
function assertCacheWritable() {
  try {
    fs.writeFileSync(CACHE_FILE + '_lock', Date.now().toString());
    fs.unlinkSync(CACHE_FILE + '_lock');
  } catch (e) {
    console.error(`✗ Cache not writable at ${CACHE_FILE}: ${e.message}`);
    console.error('  Mount the cache volume and ensure chmod 777 on /opt/pnptvapp/.broadcast-cache');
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
    `🎙️ Hey${n} — the Main Stage is back, and better than before.\n\n` +
    `We had some technical issues that took the stage offline for a bit. I'm sorry for the interruption — you deserved better, and I personally made sure it's fixed.\n\n` +
    `With Telegram and X cracking down on adult accounts, PNPtv! is one of the last free spaces for our community. Keeping it running takes real effort and resources.\n\n` +
    `If the Main Stage means something to you, consider leaving a tip — every contribution keeps the lights on and the music playing. 🎗️\n\n` +
    `👉 ${CTA_URL}\n\n` +
    `— Santino`
  );
}

function dmES(name) {
  const n = name ? ` ${name}` : '';
  return (
    `🎙️ Hey${n} — el Main Stage está de vuelta, y mejor que antes.\n\n` +
    `Tuvimos problemas técnicos que lo dejaron offline un momento. Les pido disculpas por la interrupción — se merecían algo mejor, y yo mismo me encargué de arreglarlo.\n\n` +
    `Con Telegram y X borrando cuentas adultas, PNPtv! es uno de los últimos espacios libres para nuestra comunidad. Mantenerlo cuesta esfuerzo y recursos reales.\n\n` +
    `Si el Main Stage te importa, considera dejar una donación — cada aporte mantiene las luces encendidas y la música sonando. 🎗️\n\n` +
    `👉 ${CTA_URL}\n\n` +
    `— Santino`
  );
}

async function main() {
  assertCacheWritable();
  await initializePostgres();

  const { rows: audience } = await query(`
    SELECT id, username, first_name, language
    FROM users
    WHERE COALESCE(is_deleted, false) = false
      AND is_active = true
      AND UPPER(COALESCE(tier,'free')) != 'BANNED'
    ORDER BY id
    ${LIMIT ? `LIMIT ${LIMIT}` : ''}
  `);

  // Santino is sender; he still receives the DM for QA — force-include if not in audience
  const targets = [...audience];
  if (!targets.some(u => String(u.id) === SANTINO_ID)) {
    const { rows: s } = await query(
      `SELECT id, username, first_name, language FROM users WHERE id::text = $1`, [SANTINO_ID]
    );
    if (s.length) targets.unshift(s[0]);
  }

  console.log('══════════════════════════════════════════════════════════════');
  console.log('  PNPtv! — Main Stage Back — 2026-10-29 (from SantinoFurioso)');
  console.log(`  Audience  : ${targets.length} users`);
  console.log(`  Campaign  : ${CAMPAIGN}`);
  console.log(`  Sender    : SantinoFurioso (${SANTINO_ID})`);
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
      await sendSystemDM(
        SANTINO_ID,
        String(u.id),
        text,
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
