#!/usr/bin/env node
'use strict';
/**
 * broadcast-push-optin-email-2026-11-13.js
 * Email broadcast to all active users who have an email address but no push
 * subscription, encouraging them to enable push notifications on pnptv.app.
 *
 * Audience: ~3,504 users (email set, no push_subscriptions row, active, not banned).
 * Dedup:    push_optin_email_log (user_id PK) — created on first run.
 * Batching: BATCH_SIZE=20 with DELAY_MS=2000 between batches (SMTP rate-limit guard).
 *
 * Usage:
 *   node broadcast-push-optin-email-2026-11-13.js [--dry-run]
 *
 * Docker (recommended — isolate from live bot process):
 *   docker run --rm --network pnptvapp_pnptvapp_net \
 *     --env-file /opt/pnptvapp/.env.production \
 *     -e POSTGRES_HOST=pg-pnptv -e POSTGRES_PORT=5432 \
 *     -e POSTGRES_DATABASE=pnptvbot -e POSTGRES_USER=pnptvbot \
 *     -e POSTGRES_PASSWORD=... -e POSTGRES_SSL=false \
 *     -v /opt/pnptvapp:/app pnptv-bot:latest \
 *     node /app/apps/backend/scripts/broadcast-push-optin-email-2026-11-13.js [--dry-run]
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');

try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const nodemailer = require('nodemailer');
const { query } = require(path.join(BACKEND, 'config/postgres'));

// ── Config ────────────────────────────────────────────────────────────────────

const DRY_RUN     = process.argv.includes('--dry-run');
const BROADCAST_ID = 'push-optin-email-2026-11-13';
const BATCH_SIZE  = 5;   // 5 per batch, 30s apart = ~600/hour (Hostinger safe zone)
const DELAY_MS    = 30_000;
const FROM        = process.env.PNPTV_FROM_EMAIL || 'PNPtv! <noreply@pnptv.app>';

// ── SMTP transport (Hostinger) ────────────────────────────────────────────────

const transport = nodemailer.createTransport({
  host:   process.env.PNPTV_SMTP_HOST  || process.env.SMTP_HOST  || 'smtp.hostinger.com',
  port:   parseInt(process.env.PNPTV_SMTP_PORT  || process.env.SMTP_PORT  || '587'),
  secure: false,
  auth: {
    user: process.env.PNPTV_SMTP_USER  || process.env.SMTP_USER  || 'hello@pnptv.app',
    pass: process.env.PNPTV_SMTP_PASS  || process.env.SMTP_PASSWORD,
  },
  pool: true,
  maxConnections: 2,
  rateDelta: 1000,
  rateLimit: 3,
});

// ── Copy ──────────────────────────────────────────────────────────────────────

const COPY = {
  en: {
    subject: `⚡ You missed the flash — enable alerts so you're first next time`,
    text: `⚡ Flash alerts — be first

Today's Lifetime PRIME flash at $50 sold to push subscribers 30 seconds before the DM hit your inbox. Only 72 people had alerts enabled out of 13,000+.

Enable alerts now → https://pnptv.app/

Open pnptv.app in Chrome or Safari → tap the ⚡ Flash alerts pill → Allow.

That's it. You'll be pinged the moment the next flash drops.

— PNPtv!

──────────────
To stop receiving emails like this, reply with "unsubscribe" or email support@pnptv.app.
PNPtv! · pnptv.app`,
  },
  es: {
    subject: `⚡ Te perdiste el flash — activa alertas para ser el primero`,
    text: `⚡ Avisos flash — sé el primero

La oferta Lifetime PRIME de hoy a $50 llegó a los suscriptores de push 30 segundos antes de que el DM llegara a tu bandeja de entrada. Solo 72 personas tenían las alertas activadas de más de 13,000.

Activa las alertas ahora → https://pnptv.app/

Abre pnptv.app en Chrome o Safari → toca la pastilla "⚡ Avisos flash" → Permitir.

Eso es todo. Te avisaremos en el momento en que caiga el próximo flash.

— PNPtv!

──────────────
Para dejar de recibir correos como este, responde "cancelar suscripción" o escribe a support@pnptv.app.
PNPtv! · pnptv.app`,
  },
};

// ── HTML builder ──────────────────────────────────────────────────────────────

function buildHtml(lang) {
  const isEs = lang === 'es';
  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${isEs ? '⚡ Activa alertas flash en PNPtv' : '⚡ Enable flash alerts on PNPtv'}</title>
</head>
<body style="margin:0;padding:0;background:#0a0a0a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0a;padding:32px 16px;">
  <tr><td align="center">
    <table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#111;border-radius:16px;overflow:hidden;border:1px solid #222;">

      <!-- Hero -->
      <tr><td style="background:linear-gradient(135deg,#1a1a2e,#16213e);padding:36px 32px 28px;text-align:center;border-bottom:1px solid #222;">
        <div style="font-size:40px;margin-bottom:10px;">⚡</div>
        <div style="color:#f59e0b;font-size:11px;font-weight:700;letter-spacing:2px;text-transform:uppercase;margin-bottom:8px;">
          ${isEs ? 'AVISOS FLASH' : 'FLASH ALERTS'}
        </div>
        <div style="color:#fff;font-size:22px;font-weight:800;line-height:1.3;letter-spacing:-0.3px;">
          ${isEs ? 'Sé el primero' : 'Be first'}
        </div>
      </td></tr>

      <!-- Body -->
      <tr><td style="padding:32px;">
        <p style="color:#e4e4e7;font-size:16px;line-height:1.65;margin:0 0 20px;">
          ${isEs
            ? 'La oferta Lifetime PRIME de hoy a <strong style="color:#f59e0b;">$50</strong> llegó a los suscriptores de push <strong>30 segundos</strong> antes de que el DM llegara a tu bandeja de entrada.'
            : 'Today\'s Lifetime PRIME flash at <strong style="color:#f59e0b;">$50</strong> sold to push subscribers <strong>30 seconds</strong> before the DM hit your inbox.'}
        </p>
        <p style="color:#a1a1aa;font-size:14px;line-height:1.6;margin:0 0 28px;">
          ${isEs
            ? 'Solo <strong style="color:#fff;">72 personas</strong> tenían las alertas activadas de más de 13,000. La próxima vez, sé de los primeros.'
            : 'Only <strong style="color:#fff;">72 people</strong> had alerts enabled out of 13,000+. Next time, be one of them.'}
        </p>

        <!-- CTA -->
        <table width="100%" cellpadding="0" cellspacing="0">
          <tr><td align="center" style="padding:4px 0 28px;">
            <a href="https://pnptv.app/"
               style="display:inline-block;background:#f59e0b;color:#000;font-weight:800;font-size:16px;padding:16px 44px;border-radius:12px;text-decoration:none;letter-spacing:0.2px;">
              ${isEs ? 'Activar alertas en PNPtv →' : 'Enable alerts on PNPtv →'}
            </a>
          </td></tr>
        </table>

        <!-- Instruction -->
        <table width="100%" cellpadding="0" cellspacing="0" style="background:#1a1a1a;border-radius:10px;border:1px solid #2a2a2a;">
          <tr><td style="padding:18px 20px;">
            <p style="color:#71717a;font-size:12px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;margin:0 0 10px;">
              ${isEs ? 'CÓMO ACTIVARLAS' : 'HOW TO ENABLE'}
            </p>
            <p style="color:#d4d4d8;font-size:14px;line-height:1.6;margin:0;">
              ${isEs
                ? 'Abre <strong>pnptv.app</strong> en Chrome o Safari → toca la pastilla <strong>⚡ Avisos flash</strong> → <strong>Permitir</strong>.'
                : 'Open <strong>pnptv.app</strong> in Chrome or Safari → tap the <strong>⚡ Flash alerts</strong> pill → <strong>Allow</strong>.'}
            </p>
          </td></tr>
        </table>
      </td></tr>

      <!-- Footer -->
      <tr><td style="border-top:1px solid #1f1f1f;padding:20px 32px;text-align:center;">
        <p style="color:#3f3f46;font-size:12px;line-height:1.6;margin:0;">
          PNPtv! &middot; <a href="https://pnptv.app" style="color:#3f3f46;text-decoration:underline;">pnptv.app</a><br>
          <a href="mailto:support@pnptv.app" style="color:#3f3f46;text-decoration:underline;">support@pnptv.app</a><br>
          <span style="color:#27272a;">
            ${isEs
              ? 'Para cancelar la suscripción, responde "cancelar" o escríbenos a support@pnptv.app.'
              : 'To unsubscribe, reply "unsubscribe" or email support@pnptv.app.'}
          </span>
        </p>
      </td></tr>

    </table>
  </td></tr>
</table>
</body>
</html>`;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function resolveLang(raw) {
  return String(raw || '').toLowerCase().startsWith('es') ? 'es' : 'en';
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ── Audience SQL ──────────────────────────────────────────────────────────────

const AUDIENCE_SQL = `
  SELECT u.id, u.email, COALESCE(u.language, 'en') AS language
    FROM users u
   WHERE u.email IS NOT NULL AND u.email != ''
     AND COALESCE(u.is_active, true) = true
     AND u.role != 'banned'
     AND (u.username IS NULL OR u.username NOT LIKE 'deleted_%')
     AND NOT EXISTS (SELECT 1 FROM push_subscriptions ps WHERE ps.user_id = u.id)
   ORDER BY u.id
`;

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log(`\n═ ${BROADCAST_ID}${DRY_RUN ? ' [DRY RUN]' : ''} ═`);

  // Ensure dedup table exists
  await query(`
    CREATE TABLE IF NOT EXISTS push_optin_email_log (
      user_id  text        PRIMARY KEY,
      sent_at  timestamptz NOT NULL DEFAULT NOW()
    )
  `);

  // Fetch eligible audience
  const { rows: users } = await query(AUDIENCE_SQL);

  // Fetch already-sent users
  const { rows: sentRows } = await query(`SELECT user_id FROM push_optin_email_log`);
  const alreadySent = new Set(sentRows.map((r) => r.user_id));

  const targets = users.filter((u) => !alreadySent.has(u.id));

  console.log(` Eligible (email, no push sub): ${users.length}`);
  console.log(` Already sent:                  ${alreadySent.size}`);
  console.log(` New targets:                   ${targets.length}`);

  if (DRY_RUN) {
    console.log('\n── Preview EN ──');
    console.log(' Subject:', COPY.en.subject);
    console.log(COPY.en.text.split('\n').slice(0, 6).join('\n'));
    console.log('\n── Preview ES ──');
    console.log(' Subject:', COPY.es.subject);
    console.log(COPY.es.text.split('\n').slice(0, 6).join('\n'));
    console.log(`\nWould send to ${targets.length} addresses. Remove --dry-run to send.\n`);
    process.exit(0);
  }

  if (!targets.length) {
    console.log('Nothing to send — all eligible users already received this email.');
    process.exit(0);
  }

  // Verify SMTP credentials are present
  if (!process.env.PNPTV_SMTP_PASS && !process.env.SMTP_PASSWORD) {
    throw new Error('SMTP password not set (PNPTV_SMTP_PASS or SMTP_PASSWORD required)');
  }

  let sent = 0;
  let errors = 0;

  // Process in batches
  for (let i = 0; i < targets.length; i += BATCH_SIZE) {
    const batch = targets.slice(i, i + BATCH_SIZE);

    for (const user of batch) {
      const lang = resolveLang(user.language);
      const copy = COPY[lang];

      try {
        await transport.sendMail({
          from: FROM,
          to: user.email,
          subject: copy.subject,
          text: copy.text,
          html: buildHtml(lang),
          headers: {
            'X-Broadcast-ID': BROADCAST_ID,
            'List-Unsubscribe': '<mailto:support@pnptv.app?subject=unsubscribe>',
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          },
        });

        // Record in dedup log
        await query(
          `INSERT INTO push_optin_email_log (user_id, sent_at)
           VALUES ($1, NOW())
           ON CONFLICT (user_id) DO NOTHING`,
          [user.id]
        );

        sent++;
      } catch (err) {
        errors++;
        if (errors <= 10) {
          console.error(`  [error] ${user.email}: ${err.message}`);
        }
      }
    }

    const done = Math.min(i + BATCH_SIZE, targets.length);
    console.log(`  Progress: ${done}/${targets.length} processed (sent: ${sent}, errors: ${errors})`);

    // Delay between batches (skip after last batch)
    if (i + BATCH_SIZE < targets.length) {
      await sleep(DELAY_MS);
    }
  }

  console.log(`\n═ done — sent: ${sent}, errors: ${errors} out of ${targets.length} targets ═\n`);
  process.exit(0);
}

main().catch((err) => { console.error('Fatal:', err.message); process.exit(1); });
