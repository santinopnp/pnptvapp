#!/usr/bin/env node
'use strict';

/**
 * broadcast-email-month15-flash-20261030.js
 *
 * Flash deal — 6 hours only.
 * Audience : all non-PRIME, non-banned, non-deleted active users with a real email
 * Channel  : Email (Hostinger SMTP via emailService)
 * Offer    : 1 month PRIME for $15 (normally $24.99 — 40% off), code MONTH15
 * Dedup    : broadcast_dedup LIKE 'email-month15-flash-20261030%'
 *
 * Dry run:
 *   docker run --rm --network pnptvapp_pnptvapp_net \
 *     --env-file <(docker exec pnptv-bot printenv | grep -v '^HOME=\|^PATH=\|^HOSTNAME=') \
 *     -v /opt/pnptvapp:/app -w /app node:24-alpine \
 *     node apps/backend/scripts/broadcast-email-month15-flash-20261030.js --dry-run
 *
 * Live:
 *   docker run --rm --network pnptvapp_pnptvapp_net \
 *     --env-file <(docker exec pnptv-bot printenv | grep -v '^HOME=\|^PATH=\|^HOSTNAME=') \
 *     -v /opt/pnptvapp:/app -w /app node:24-alpine \
 *     node apps/backend/scripts/broadcast-email-month15-flash-20261030.js
 *
 * Limit test (first 5):
 *   ... node apps/backend/scripts/broadcast-email-month15-flash-20261030.js --limit=5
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
const emailService                  = require(path.join(BACKEND, 'services/emailservice'));

process.on('uncaughtException', (err) => {
  if (err.message?.includes('ECONNREFUSED') || err.message?.includes('Connection is closed')) return;
  console.error('Uncaught:', err.message); process.exit(1);
});

const DRY_RUN   = process.argv.includes('--dry-run');
const LIMIT_ARG = process.argv.find(a => a.startsWith('--limit='));
const LIMIT     = LIMIT_ARG ? parseInt(LIMIT_ARG.split('=')[1], 10) : 0;

const CAMPAIGN       = 'email-month15-flash-20261030';
const SANTINO_ID     = '8599671840';
const SANTINO_EMAIL  = 'CARLOSJIMENEZMANRIQUE@gmail.com';
const CTA_URL        = 'https://pnptv.app/subscribe?promo=MONTH15';
const SUBJECT        = '⏰ 6 hours only: 1 month PRIME for $15 — code MONTH15';
const EMAIL_DELAY_MS = 500;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ── Name helper ───────────────────────────────────────────────────────────────

function pickName(u) {
  const raw = String(u.first_name || '').trim().replace(/[^\p{L}\p{N}\s]/gu, '').trim();
  if (raw && raw.length >= 2 && !/^\d+$/.test(raw)) return raw.split(/[\s:,]/)[0];
  return u.username || null;
}

// ── HTML builder ──────────────────────────────────────────────────────────────

function buildHtml(firstName) {
  const greeting = firstName ? `Hey ${firstName},` : 'Hey,';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>PNPtv! Flash Deal</title>
</head>
<body style="margin:0;padding:0;background:#0a0a0a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#f0f0f0">

  <!-- Preheader (hidden) -->
  <div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden">
    40% off — 1 month PRIME for $15. Code MONTH15. 6 hours only. Only 50 spots.
  </div>

  <!-- Wrapper -->
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0a;padding:32px 16px">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" style="max-width:580px;background:#111111;border-radius:16px;overflow:hidden;border:1px solid #222222">

          <!-- Header bar -->
          <tr>
            <td style="background:#ff6b35;padding:6px 24px;text-align:center">
              <span style="font-size:13px;font-weight:700;color:#fff;letter-spacing:0.08em;text-transform:uppercase">⏰ Flash Deal — 6 Hours Only</span>
            </td>
          </tr>

          <!-- Logo -->
          <tr>
            <td style="padding:28px 32px 0;text-align:center">
              <img src="https://pnptv.app/logo-final.png" alt="PNPtv!" width="64" height="64" style="border-radius:14px;display:inline-block">
            </td>
          </tr>

          <!-- Hero text -->
          <tr>
            <td style="padding:20px 32px 0;text-align:center">
              <h1 style="margin:0;font-size:32px;font-weight:800;color:#ffffff;line-height:1.15">
                1 month PRIME<br>
                <span style="color:#ff6b35">for $15</span>
              </h1>
              <p style="margin:8px 0 0;font-size:15px;color:#888888;text-decoration:line-through">normally $24.99</p>
              <p style="margin:4px 0 0;font-size:13px;font-weight:600;color:#ff6b35;letter-spacing:0.04em;text-transform:uppercase">40% off · today only</p>
            </td>
          </tr>

          <!-- Body copy -->
          <tr>
            <td style="padding:28px 32px 0">
              <p style="margin:0 0 16px;font-size:16px;color:#dddddd;line-height:1.6">
                ${greeting}
              </p>
              <p style="margin:0 0 16px;font-size:16px;color:#dddddd;line-height:1.6">
                For the next 6 hours, 1 month of full PRIME access is <strong style="color:#ffffff">$15</strong>.
                Normally $24.99 — that's 40% off. Only 50 spots available.
              </p>

              <!-- Promo code block -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
                     style="background:#1a1a1a;border:1px solid #ff6b3533;border-radius:12px;margin:24px 0">
                <tr>
                  <td style="padding:20px 24px;text-align:center">
                    <p style="margin:0 0 6px;font-size:12px;font-weight:600;color:#888888;letter-spacing:0.12em;text-transform:uppercase">Your promo code</p>
                    <p style="margin:0;font-size:28px;font-weight:900;color:#ff6b35;letter-spacing:0.12em">MONTH15</p>
                    <p style="margin:8px 0 0;font-size:13px;color:#666666">Applied automatically at checkout</p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- CTA button -->
          <tr>
            <td style="padding:8px 32px 32px;text-align:center">
              <a href="${CTA_URL}"
                 style="display:inline-block;background:#ff6b35;color:#ffffff;text-decoration:none;font-weight:800;font-size:16px;padding:16px 36px;border-radius:12px;letter-spacing:0.02em">
                Claim My Spot →
              </a>
              <p style="margin:12px 0 0;font-size:13px;color:#555555">
                <a href="${CTA_URL}" style="color:#666666;text-decoration:none">pnptv.app/subscribe?promo=MONTH15</a>
              </p>
            </td>
          </tr>

          <!-- Divider -->
          <tr>
            <td style="padding:0 32px">
              <div style="border-top:1px solid #1f1f1f"></div>
            </td>
          </tr>

          <!-- What's included -->
          <tr>
            <td style="padding:24px 32px">
              <p style="margin:0 0 12px;font-size:13px;font-weight:700;color:#888888;letter-spacing:0.08em;text-transform:uppercase">PRIME includes</p>
              <table role="presentation" cellpadding="0" cellspacing="0">
                <tr><td style="padding:3px 0;font-size:14px;color:#bbbbbb">✓&nbsp;&nbsp;All exclusive videos &amp; VOD library</td></tr>
                <tr><td style="padding:3px 0;font-size:14px;color:#bbbbbb">✓&nbsp;&nbsp;Live events &amp; mainstage access</td></tr>
                <tr><td style="padding:3px 0;font-size:14px;color:#bbbbbb">✓&nbsp;&nbsp;Private calls with creators</td></tr>
                <tr><td style="padding:3px 0;font-size:14px;color:#bbbbbb">✓&nbsp;&nbsp;Ru$h rewards on every action</td></tr>
              </table>
            </td>
          </tr>

          <!-- Divider -->
          <tr>
            <td style="padding:0 32px">
              <div style="border-top:1px solid #1f1f1f"></div>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding:20px 32px 28px;text-align:center">
              <p style="margin:0 0 6px;font-size:12px;color:#444444">
                PNPtv! &middot; <a href="https://pnptv.app" style="color:#444444;text-decoration:none">pnptv.app</a>
              </p>
              <p style="margin:0;font-size:11px;color:#333333">
                You're receiving this because you have an account on PNPtv!.<br>
                <a href="https://pnptv.app/settings" style="color:#555555;text-decoration:underline">Manage email preferences</a>
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>

</body>
</html>`;
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  await initializePostgres();

  // Load non-PRIME audience with a valid email
  const { rows: audience } = await query(`
    SELECT u.id, u.username, u.first_name, u.email
    FROM users u
    WHERE COALESCE(u.is_deleted, false) = false
      AND u.is_active = true
      AND UPPER(COALESCE(u.tier, 'free')) NOT IN ('PRIME', 'BANNED')
      AND u.email IS NOT NULL
      AND u.email <> ''
      AND u.email NOT LIKE '%@telegram.pnptv.app'
      AND NOT EXISTS (
        SELECT 1 FROM user_entitlements ue
        WHERE ue.user_id::text = u.id::text
          AND ue.add_on_id IN ('prime', 'pnp-member')
          AND ue.is_consumed = false
          AND (ue.is_lifetime = true OR ue.expires_at > NOW())
      )
    ORDER BY u.id
    ${LIMIT ? `LIMIT ${LIMIT}` : ''}
  `);

  // Force-include Santino at position 0 for QA
  const targets = [...audience];
  const santinoInList = targets.some(u => String(u.id) === SANTINO_ID);
  if (!santinoInList) {
    const { rows: s } = await query(
      `SELECT id, username, first_name, email FROM users WHERE id::text = $1`,
      [SANTINO_ID]
    );
    if (s.length) {
      // Override email so QA copy lands in Santino's personal inbox
      targets.unshift({ ...s[0], email: SANTINO_EMAIL });
    }
  }

  console.log('══════════════════════════════════════════════════════════════');
  console.log('  PNPtv! — MONTH15 Flash Deal Email Broadcast — 2026-10-30');
  console.log(`  Audience  : ${targets.length} users`);
  console.log(`  Campaign  : ${CAMPAIGN}`);
  console.log(`  Subject   : ${SUBJECT}`);
  console.log(`  Mode      : ${DRY_RUN ? 'DRY RUN' : 'LIVE'}`);
  console.log('══════════════════════════════════════════════════════════════\n');

  if (DRY_RUN) {
    const samples = targets.slice(0, 3);
    for (const u of samples) {
      const name = pickName(u);
      const html = buildHtml(name);
      console.log(`  [${u.id}] ${u.username || '(no username)'} <${u.email}>`);
      console.log(`  Greeting: ${name ? `Hey ${name},` : 'Hey,'}`);
      console.log(`  HTML length: ${html.length} chars`);
      console.log('  ---');
    }
    console.log(`\n  DRY RUN — would email ${targets.length} users. Remove --dry-run to send.\n`);
    process.exit(0);
  }

  let sent = 0, failed = 0, skipped = 0;

  for (const u of targets) {
    // Campaign-wide dedup check
    const { rows: already } = await query(
      `SELECT 1 FROM broadcast_dedup WHERE batch_id LIKE $1 AND user_id = $2`,
      [CAMPAIGN + '%', u.id]
    );
    if (already.length > 0) { skipped++; continue; }

    const name = pickName(u);
    const html = buildHtml(name);

    try {
      const result = await emailService.send({
        to:      u.email,
        subject: SUBJECT,
        html,
      });

      if (result && result.success === false && result.mode !== 'suppressed') {
        throw new Error(result.error || 'send returned success=false');
      }

      await query(
        `INSERT INTO broadcast_dedup (batch_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [CAMPAIGN, u.id]
      );

      sent++;
      if (sent % 100 === 0) console.log(`  … ${sent} sent`);
    } catch (err) {
      console.error(`  ✗ ${u.id} ${u.username || ''} <${u.email}>: ${err.message}`);
      failed++;
    }

    await sleep(EMAIL_DELAY_MS);
  }

  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(`  Sent    : ${sent}`);
  console.log(`  Failed  : ${failed}`);
  console.log(`  Skipped : ${skipped}`);
  console.log('══════════════════════════════════════════════════════════════\n');
  process.exit(failed > 50 ? 1 : 0);
}

main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
