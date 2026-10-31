#!/usr/bin/env node
'use strict';

/**
 * broadcast-checkout-restored-tg-20261031.js
 *
 * Oct 31 — Telegram DM: checkout restored + yearly50 + lifetime100 reminder.
 *
 * Audience : ALL users with telegram_id (non-deleted, non-banned)
 *            Santino (8599671840) force-sent first for QA.
 * Channel  : Telegram DM only
 * Dedup    : broadcast_dedup LIKE 'checkout-restored-tg-20261031%'
 *
 * Dry run:
 *   docker run --rm --network pnptvapp_pnptvapp_net \
 *     --env-file <(docker exec pnptv-bot printenv | grep -v '^HOME=\|^PATH=\|^HOSTNAME=') \
 *     -v /opt/pnptvapp:/app -w /app node:24-alpine \
 *     node apps/backend/scripts/broadcast-checkout-restored-tg-20261031.js --dry-run
 *
 * Live:
 *   docker run --rm --network pnptvapp_pnptvapp_net \
 *     --env-file <(docker exec pnptv-bot printenv | grep -v '^HOME=\|^PATH=\|^HOSTNAME=') \
 *     -v /opt/pnptvapp:/app -w /app node:24-alpine \
 *     node apps/backend/scripts/broadcast-checkout-restored-tg-20261031.js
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

// telegraf lives in root node_modules, not backend's
const TG_ROOT = path.join(BACKEND, '../../node_modules');
const { Telegram } = require(path.join(TG_ROOT, 'telegraf'));

try { nm('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { nm('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query, initializePostgres } = require(path.join(BACKEND, 'config/postgres'));

process.on('uncaughtException', (err) => {
  if (err.message?.includes('ECONNREFUSED') || err.message?.includes('Connection is closed')) return;
  console.error('Uncaught:', err.message); process.exit(1);
});

const DRY_RUN   = process.argv.includes('--dry-run');
const LIMIT_ARG = process.argv.find(a => a.startsWith('--limit='));
const LIMIT     = LIMIT_ARG ? parseInt(LIMIT_ARG.split('=')[1], 10) : 0;

const CAMPAIGN    = 'checkout-restored-tg-20261031';
const SANTINO_ID  = '8599671840'; // platform user_id (= his Telegram user_id)
const TG_DELAY_MS = 150;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const isEs  = lang => typeof lang === 'string' && lang.toLowerCase().startsWith('es');

function pickName(u) {
  const raw = String(u.first_name || '').trim().replace(/[^\p{L}\p{N}\s]/gu, '').trim();
  if (raw && raw.length >= 2 && !/^\d+$/.test(raw)) return raw.split(/[\s:,]/)[0];
  return u.username || null;
}

// ── Copy ─────────────────────────────────────────────────────────────────────

function tgText(name, lang) {
  const n = name ? ` ${name}` : '';

  if (isEs(lang)) {
    return (
      `🔥 <b>Tu PRIME te está esperando.</b>\n\n` +
      `Hola${n} — el checkout de PNPtv ya funciona, y ahora puedes elegir el proveedor de pago que más te convenga: <b>Link by Stripe</b>, <b>Topper</b> o <b>Swapped</b>. Solo haz clic en "Pagar con tarjeta" y escoge.\n\n` +
      `🎟 <b>PRIME Anual — $50</b>\n` +
      `Un año completo de acceso exclusivo.\n` +
      `👉 https://pnptv.app/yearly50\n\n` +
      `💎 <b>PRIME de por vida — $100</b>\n` +
      `Un solo pago. PRIME para siempre.\n` +
      `👉 https://pnptv.app/lifetime100\n\n` +
      `🖤 — PNPtv!`
    );
  }

  return (
    `🔥 <b>Your PRIME is waiting.</b>\n\n` +
    `Hey${n} — PNPtv checkout is back and better. Choose the payment provider that works best for you: <b>Link by Stripe</b>, <b>Topper</b>, or <b>Swapped</b>. Just tap "Pay with card" and pick.\n\n` +
    `🎟 <b>Yearly PRIME — $50</b>\n` +
    `A full year of exclusive access.\n` +
    `👉 https://pnptv.app/yearly50\n\n` +
    `💎 <b>Lifetime PRIME — $100</b>\n` +
    `One payment. PRIME forever.\n` +
    `👉 https://pnptv.app/lifetime100\n\n` +
    `🖤 — PNPtv!`
  );
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  await initializePostgres();

  if (!process.env.BOT_TOKEN) {
    console.error('❌  BOT_TOKEN not set'); process.exit(1);
  }
  const tg = new Telegram(process.env.BOT_TOKEN);

  // Audience: all users with telegram_id, not deleted/banned
  const { rows: audience } = await query(`
    SELECT id, username, first_name, telegram, language
    FROM users
    WHERE COALESCE(is_deleted, false) = false
      AND telegram IS NOT NULL
      AND telegram::text != ''
      AND UPPER(COALESCE(tier, 'free')) != 'BANNED'
    ORDER BY id
    ${LIMIT ? `LIMIT ${LIMIT}` : ''}
  `);

  // Force-include Santino first for QA (he gets it regardless of filters)
  const targets = [...audience];
  if (!targets.some(u => String(u.id) === SANTINO_ID)) {
    const { rows: s } = await query(
      `SELECT id, username, first_name, telegram, language FROM users WHERE id::text = $1`,
      [SANTINO_ID]
    );
    if (s.length && s[0].telegram) targets.unshift(s[0]);
  }

  console.log('══════════════════════════════════════════════════════════════');
  console.log('  PNPtv! — Checkout Restored + yearly50 + lifetime100');
  console.log(`  Audience  : ${targets.length} users with Telegram`);
  console.log(`  Campaign  : ${CAMPAIGN}`);
  console.log(`  Mode      : ${DRY_RUN ? 'DRY RUN' : '🚀 LIVE'}`);
  console.log('══════════════════════════════════════════════════════════════\n');

  if (DRY_RUN) {
    const sample = targets.slice(0, 3);
    for (const u of sample) {
      const lang = u.language || 'en';
      const name = pickName(u);
      console.log(`  [${u.id}] @${u.username || '(none)'}  lang=${lang}  tg=${u.telegram}`);
      console.log(tgText(name, lang));
      console.log('---');
    }
    console.log(`\n  DRY RUN — would DM ${targets.length} users via Telegram. Remove --dry-run to send.\n`);
    process.exit(0);
  }

  let sent = 0, failed = 0, skipped = 0;

  for (const u of targets) {
    const telegramId = String(u.telegram || '').trim();
    if (!telegramId) { skipped++; continue; }

    // Dedup
    const { rows: already } = await query(
      `SELECT 1 FROM broadcast_dedup WHERE batch_id LIKE $1 AND user_id = $2`,
      [`${CAMPAIGN}%`, String(u.id)]
    );
    if (already.length > 0) { skipped++; continue; }

    const lang = u.language || 'en';
    const name = u.first_name || u.username || null;

    try {
      await tg.sendMessage(telegramId, tgText(name, lang), { parse_mode: 'HTML' });
      await query(
        `INSERT INTO broadcast_dedup (batch_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [CAMPAIGN, String(u.id)]
      );
      sent++;
      if (sent % 200 === 0) console.log(`  … ${sent} sent`);
    } catch (err) {
      const msg = (err.description || err.message || '?').slice(0, 200);
      if (!msg.includes('blocked') && !msg.includes('deactivated') && !msg.includes('not found')) {
        console.error(`  ✗ [${u.id}] @${u.username || ''}: ${msg}`);
      }
      failed++;
    }
    await sleep(TG_DELAY_MS);
  }

  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(`  Sent    : ${sent}`);
  console.log(`  Failed  : ${failed}  (includes blocked/deactivated)`);
  console.log(`  Skipped : ${skipped}  (already received)`);
  console.log('══════════════════════════════════════════════════════════════\n');
  process.exit(failed > 200 ? 1 : 0);
}

main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
