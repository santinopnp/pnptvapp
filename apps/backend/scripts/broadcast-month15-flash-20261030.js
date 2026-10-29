#!/usr/bin/env node
'use strict';

/**
 * broadcast-month15-flash-20261030.js
 *
 * Flash promo: 1 month PRIME for $15 (code MONTH15, 40% off $24.99).
 * Window: 6 hours only — 01:00–07:00 UTC Oct 30 2026.
 * Max spots: 50.
 *
 * Audience : all non-PRIME, non-banned, non-deleted active users
 *            + Santino force-included first for QA
 * Channel  : in-app DM only (bilingual EN/ES by user.language)
 * Sender   : PNPtv! News (8552451957)
 * Dedup    : broadcast_dedup campaign key = 'month15-flash-20261030'
 *
 * ─────────────────────────────────────────────────────────────────
 * RUN IN DEDICATED CONTAINER:
 *   docker run --rm \
 *     --network pnptvapp_default \
 *     -v /opt/pnptvapp:/app \
 *     -v /opt/pnptvapp/.broadcast-cache:/cache \
 *     $(docker inspect pnptv-bot --format='{{range .Config.Env}}-e {{.}} {{end}}') \
 *     node:20-alpine \
 *     node /app/apps/backend/scripts/broadcast-month15-flash-20261030.js --dry-run
 *
 * Remove --dry-run to go live. Use --limit=N to cap audience size.
 * ─────────────────────────────────────────────────────────────────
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

const CAMPAIGN   = 'month15-flash-20261030';
const SANTINO_ID = '8599671840';
const SENDER_ID  = '8552451957'; // PNPtv! News
const HERO_URL   = 'https://pnptv.app/uploads/covers/8f5f4dd1-7bdb-4571-b026-e09d91113c91-1789977372434.webp';
const CTA_URL    = 'https://pnptv.app/subscribe?promo=MONTH15';

const DM_DELAY_MS = 80;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function pickName(u) {
  const raw = String(u.first_name || '').trim().replace(/[^\p{L}\p{N}\s]/gu, '').trim();
  if (raw && raw.length >= 2 && !/^\d+$/.test(raw)) return raw.split(/[\s:,]/)[0];
  return u.username || null;
}

function dmText(u) {
  const name    = pickName(u);
  const n       = name ? ` ${name}` : '';
  const isEs    = String(u.language || '').toLowerCase().startsWith('es');

  if (isEs) {
    return (
      `Hola${n} 👋\n\n` +
      `Solo por las próximas 6 horas — 1 mes de PRIME por $15.\n\n` +
      `Acceso total: contenido exclusivo, shows en vivo, sesiones privadas. Todo desbloqueado.\n\n` +
      `Normalmente $24.99. Tu código: MONTH15\n\n` +
      `Solo 50 cupos. Primero en llegar, primero en tomar.\n\n` +
      `👉 ${CTA_URL}\n\n` +
      `— Santino @ PNPtv!`
    );
  }

  return (
    `Hey${n} 👋\n\n` +
    `For the next 6 hours only — 1 month of PRIME for $15.\n\n` +
    `That's full access: exclusive content, live shows, private sessions. Everything unlocked.\n\n` +
    `Normally $24.99. Your code: MONTH15\n\n` +
    `Only 50 spots. First come, first served.\n\n` +
    `👉 ${CTA_URL}\n\n` +
    `— Santino @ PNPtv!`
  );
}

async function main() {
  await initializePostgres();

  const { rows: audience } = await query(`
    SELECT id, username, first_name, language
    FROM users
    WHERE COALESCE(is_deleted, false) = false
      AND is_active = true
      AND UPPER(COALESCE(tier,'free')) NOT IN ('PRIME','BANNED')
    ORDER BY id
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
  console.log('  PNPtv! — MONTH15 Flash Promo — 1mo PRIME $15 — 2026-10-30');
  console.log(`  Audience  : ${targets.length} users`);
  console.log(`  Campaign  : ${CAMPAIGN}`);
  console.log(`  Sender    : PNPtv! News`);
  console.log(`  CTA       : ${CTA_URL}`);
  console.log(`  Mode      : ${DRY_RUN ? 'DRY RUN' : 'LIVE'}`);
  console.log('══════════════════════════════════════════════════════════════\n');

  if (DRY_RUN) {
    const sample = targets.slice(0, 3);
    for (const u of sample) {
      const lang = String(u.language || '').toLowerCase().startsWith('es') ? 'ES' : 'EN';
      console.log(`  [${u.id}] ${u.username || '(no username)'} — lang:${lang}`);
      console.log(dmText(u));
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

    try {
      await sendSystemDM(
        SENDER_ID,
        String(u.id),
        dmText(u),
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
      console.error(`  x ${u.id} ${u.username || ''}: ${err.message}`);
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
