#!/usr/bin/env node
'use strict';

/**
 * broadcast-prime-plans-santino-20261029-v2.js
 *
 * PRIME upsell — yearly50 ($50/yr) + lifetime100 ($100 Founders) — from SantinoFurioso.
 *
 * Audience : all non-PRIME, non-banned, non-deleted users
 * Sender   : SantinoFurioso (8599671840)
 * Channel  : in-app DM only
 * Dedup    : broadcast_dedup LIKE 'prime-plans-santino-20261029-v2%'
 *
 * Dry run:
 *   docker run --rm --network pnptvapp_pnptvapp_net \
 *     --env-file <(docker exec pnptv-bot printenv | grep -v '^HOME=\|^PATH=\|^HOSTNAME=') \
 *     -v /opt/pnptvapp:/app -w /app node:24-alpine \
 *     node apps/backend/scripts/broadcast-prime-plans-santino-20261029-v2.js --dry-run
 *
 * Live:
 *   docker run --rm --network pnptvapp_pnptvapp_net \
 *     --env-file <(docker exec pnptv-bot printenv | grep -v '^HOME=\|^PATH=\|^HOSTNAME=') \
 *     -v /opt/pnptvapp:/app -w /app node:24-alpine \
 *     node apps/backend/scripts/broadcast-prime-plans-santino-20261029-v2.js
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

const CAMPAIGN  = 'prime-plans-santino-20261029-v2';
const SENDER_ID = '8599671840'; // SantinoFurioso
const LEX_ID    = '8f5f4dd1-7bdb-4571-b026-e09d91113c91'; // Lex — QA force-include
const HERO_URL  = 'https://pnptv.app/uploads/covers/8599671840-1791600027683.webp';
const CTA_URL   = 'https://pnptv.app/subscribe';

const DM_DELAY_MS = 80;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function pickName(u) {
  const raw = String(u.first_name || '').trim().replace(/[^\p{L}\p{N}\s]/gu, '').trim();
  if (raw && raw.length >= 2 && !/^\d+$/.test(raw)) return raw.split(/[\s:,]/)[0];
  return u.username || null;
}

function dmText(name, lang) {
  const n = name ? ` ${name}` : '';
  if (lang === 'es') {
    return (
      `Hola${n} — soy Santino 🔥\n\n` +
      `Construí PNPtv! para nosotr@s — un espacio para explorar sin límites y conectar con los creadores más increíbles de la comunidad.\n\n` +
      `Dos formas de ir a fondo ahora mismo:\n\n` +
      `🔑 PRIME Anual — $50/año (menos de $5/mes)\n` +
      `Acceso a cada video exclusivo, cada show en vivo, todo el contenido PRIME.\n\n` +
      `💎 PNP Founders — $100 único pago\n` +
      `18 meses de PRIME + tu propio Canal PNP. Para los que quieren ayudarme a construir esto.\n\n` +
      `👉 ${CTA_URL}\n\n` +
      `— Santino`
    );
  }
  return (
    `Hey${n} — it's Santino 🔥\n\n` +
    `I built PNPtv! for us — a space to explore freely and connect with the wildest creators in the community.\n\n` +
    `Two ways to go all in right now:\n\n` +
    `🔑 PRIME Annual — $50/year (less than $5/mo)\n` +
    `Unlock every exclusive video, every live show, all PRIME content.\n\n` +
    `💎 PNP Founders — $100 once\n` +
    `18 months of PRIME + your own PNP Channel. For the ones who want to help build this with me.\n\n` +
    `👉 ${CTA_URL}\n\n` +
    `— Santino`
  );
}

const resolveLang = (raw) => (String(raw || '').toLowerCase().startsWith('es') ? 'es' : 'en');

async function main() {
  await initializePostgres();

  const { rows: audience } = await query(`
    SELECT id, username, first_name, COALESCE(language, 'en') AS language
      FROM users
     WHERE COALESCE(is_deleted, false) = false
       AND UPPER(COALESCE(tier, 'free')) NOT IN ('PRIME', 'BANNED')
       AND id::text != $1
     ORDER BY id
     ${LIMIT ? `LIMIT ${LIMIT}` : ''}
  `, [SENDER_ID]);

  // Force Lex in for QA if not already in audience
  const targets = [...audience];
  if (!targets.some(u => String(u.id) === LEX_ID)) {
    const { rows: lex } = await query(
      `SELECT id, username, first_name, COALESCE(language, 'en') AS language FROM users WHERE id::text = $1`,
      [LEX_ID]
    );
    if (lex.length) targets.unshift(lex[0]);
  }

  // Dedup — skip anyone already hit by this campaign
  const { rows: dedupRows } = await query(
    `SELECT user_id FROM broadcast_dedup WHERE batch_id LIKE $1`,
    [CAMPAIGN + '%']
  );
  const alreadySent = new Set(dedupRows.map(r => r.user_id));
  const fresh = targets.filter(u => !alreadySent.has(String(u.id)));

  const byLang = { en: 0, es: 0 };
  for (const u of fresh) byLang[resolveLang(u.language)]++;

  console.log('══════════════════════════════════════════════════════════════');
  console.log('  PNPtv! — PRIME $50/yr + Founders $100 — SantinoFurioso DM');
  console.log(`  Campaign  : ${CAMPAIGN}`);
  console.log(`  Audience  : ${targets.length} total · ${alreadySent.size} already sent · ${fresh.length} new`);
  console.log(`  Languages : EN ${byLang.en} · ES ${byLang.es}`);
  console.log(`  Mode      : ${DRY_RUN ? 'DRY RUN' : '🚀 LIVE'}`);
  console.log('══════════════════════════════════════════════════════════════\n');

  if (DRY_RUN) {
    console.log('── EN sample ──');
    console.log(dmText('Alex', 'en'));
    console.log('\n── ES sample ──');
    console.log(dmText('Carlos', 'es'));
    console.log(`\n  DRY RUN — would DM ${fresh.length} users. Remove --dry-run to send.\n`);
    process.exit(0);
  }

  if (!fresh.length) { console.log('  Nothing to send — all already received this campaign.'); process.exit(0); }

  let sent = 0, failed = 0, skipped = 0;

  for (const u of fresh) {
    // Re-check dedup inline in case of concurrent run
    const { rows: already } = await query(
      `SELECT 1 FROM broadcast_dedup WHERE batch_id LIKE $1 AND user_id = $2`,
      [CAMPAIGN + '%', String(u.id)]
    );
    if (already.length > 0) { skipped++; continue; }

    const lang = resolveLang(u.language);
    const name = pickName(u);
    try {
      await sendSystemDM(
        SENDER_ID,
        String(u.id),
        dmText(name, lang),
        query,
        { mediaUrl: HERO_URL, mediaType: 'image' }
      );
      await query(
        `INSERT INTO broadcast_dedup (batch_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [CAMPAIGN, String(u.id)]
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
  console.log(`  Skipped : ${skipped}`);
  console.log(`  Failed  : ${failed}`);
  console.log('══════════════════════════════════════════════════════════════\n');
  process.exit(failed > 50 ? 1 : 0);
}

main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
