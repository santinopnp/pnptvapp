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

const CAMPAIGN   = 'month15-santino-dm-20261029';
const SANTINO_ID = '8599671840';
const SENDER_ID  = '8599671840'; // SantinoFurioso — personal DM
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
  const name = pickName(u);
  const n = name ? ` ${name}` : '';
  const isES = String(u.language || '').toLowerCase().startsWith('es');
  if (isES) return (
    `Hola${n} 👋 — te escribo yo directamente.\n\n` +
    `Acabo de abrir una oferta de 1 mes de PRIME por $15. Normalmente vale $24.99.\n\n` +
    `Tu código: MONTH15 — solo 50 cupos, cierra a las 5am.\n\n` +
    `👉 ${CTA_URL}\n\n` +
    `— Santino`
  );
  return (
    `Hey${n} 👋 — this one's from me personally.\n\n` +
    `I just opened a deal: 1 month of PRIME for $15. Normally $24.99.\n\n` +
    `Your code: MONTH15 — only 50 spots, closes at 5am.\n\n` +
    `👉 ${CTA_URL}\n\n` +
    `— Santino`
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
  console.log('  PNPtv! — MONTH15 Flash · DM desde SantinoFurioso');
  console.log(`  Audiencia : ${targets.length} usuarios`);
  console.log(`  Campaña   : ${CAMPAIGN}`);
  console.log(`  Sender    : SantinoFurioso (personal DM)`);
  console.log(`  Modo      : ${DRY_RUN ? 'DRY RUN' : '🚀 LIVE'}`);
  console.log('══════════════════════════════════════════════════════════════\n');

  if (DRY_RUN) {
    for (const u of targets.slice(0, 3)) {
      console.log(`  [${u.id}] ${u.username || '(sin username)'} — lang:${u.language || 'null'}`);
      console.log(dmText(u));
      console.log('---');
    }
    console.log(`\n  DRY RUN — enviaría DM a ${targets.length} usuarios.\n`);
    process.exit(0);
  }

  let sent = 0, failed = 0, skipped = 0;

  for (const u of targets) {
    const { rows: already } = await query(
      `SELECT 1 FROM broadcast_dedup WHERE batch_id LIKE $1 AND user_id = $2`,
      [CAMPAIGN + '%', u.id]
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
      if (sent % 500 === 0) console.log(`  … ${sent} enviados`);
    } catch (err) {
      console.error(`  ✗ ${u.id} ${u.username || ''}: ${err.message}`);
      failed++;
    }
    await sleep(DM_DELAY_MS);
  }

  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(`  Enviados  : ${sent}`);
  console.log(`  Fallidos  : ${failed}`);
  console.log(`  Saltados  : ${skipped}`);
  console.log('══════════════════════════════════════════════════════════════\n');
  process.exit(failed > 50 ? 1 : 0);
}

main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
