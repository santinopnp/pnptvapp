'use strict';
/**
 * broadcast-email-wallet-activation-2026-11-11.js
 * "Wallet Awakening" — personalized email to funded-wallet users.
 *
 * Gold (≥$30): PRIME Annual for $29.99 paid from wallet
 * Silver ($1–$29): Rush 2× bonus (12 tokens/$1)
 *
 * Reads tier + balance from Redis (set by broadcast-wallet-activation-2026-11-11.js).
 * Only sends to users who have an email on file.
 *
 * Usage (isolated container — do NOT run with docker exec on live bot):
 *   docker run --rm --network pnptvapp_pnptvapp_net \
 *     $(docker exec pnptv-bot printenv | grep -E '^(POSTGRES_|PGHOST|PGPORT|PGUSER|PGPASSWORD|PGDATABASE|REDIS_|SMTP|PNPTV_SMTP)' | sed 's/^/-e /') \
 *     -v /opt/pnptvapp:/app node:20-alpine \
 *     node /app/apps/backend/scripts/broadcast-email-wallet-activation-2026-11-11.js [--dry-run]
 */

const nodemailer = require('nodemailer');
const { Pool }   = require('pg');
const Redis      = require('ioredis');

const DRY_RUN      = process.argv.includes('--dry-run');
const DELAY_MS     = 400;
const BROADCAST_ID = 'email-wallet-activation-2026-11-11';
const SENDER_ID    = '8599671840';

const pool = new Pool({
  host:     process.env.POSTGRES_HOST     || process.env.PGHOST     || 'pg-pnptv',
  port:     parseInt(process.env.POSTGRES_PORT || process.env.PGPORT || '5432'),
  database: process.env.POSTGRES_DATABASE || process.env.PGDATABASE || 'pnptvbot',
  user:     process.env.POSTGRES_USER     || process.env.PGUSER     || 'pnptvbot',
  password: process.env.POSTGRES_PASSWORD || process.env.PGPASSWORD,
  ssl:      process.env.POSTGRES_SSL === 'true' ? { rejectUnauthorized: false } : false,
});

const redis = new Redis({
  host:      process.env.REDIS_HOST     || 'redis-pnptv',
  port:      parseInt(process.env.REDIS_PORT || '6379'),
  password:  process.env.REDIS_PASSWORD || process.env.REDIS_PNPTV_PASSWORD,
  db:        parseInt(process.env.REDIS_DB   || '0'),
  keyPrefix: process.env.REDIS_KEY_PREFIX || 'pnpapp:',
});

const transport = nodemailer.createTransport({
  host:   process.env.PNPTV_SMTP_HOST || process.env.SMTP_HOST || 'smtp.hostinger.com',
  port:   parseInt(process.env.PNPTV_SMTP_PORT || process.env.SMTP_PORT || '587'),
  secure: false,
  auth: {
    user: process.env.PNPTV_SMTP_USER || process.env.SMTP_USER || 'noreply@pnptv.app',
    pass: process.env.PNPTV_SMTP_PASS || process.env.SMTP_PASSWORD,
  },
});

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function fmt(n)    { return '$' + Number(n).toFixed(2); }
function resolveLang(raw) { return String(raw || '').toLowerCase().startsWith('es') ? 'es' : 'en'; }

// ── HTML templates ────────────────────────────────────────────────────────────

function htmlGold({ balance, lang }) {
  const es = lang === 'es';
  const headline  = es ? `Tu billetera tiene ${fmt(balance)} USDC` : `Your wallet has ${fmt(balance)} USDC`;
  const subhead   = es ? '1 año de PRIME por solo $29.99' : '1 year of PRIME for just $29.99';
  const body1     = es
    ? `Solo por esta semana, puedes activar <strong>1 año completo de PRIME</strong> usando el saldo que ya tienes en tu billetera de PNPtv. No necesitas agregar ninguna tarjeta.`
    : `This week only, use your existing PNPtv wallet balance to unlock <strong>1 full year of PRIME</strong>. No card needed — your wallet does all the work.`;
  const body2     = es
    ? `Acceso completo a todo el contenido de Santino & Lex. Normalmente cuesta $99.99. Para ti, esta semana: <strong>$29.99</strong>.`
    : `Full access to everything Santino & Lex create. Normally $99.99. For you, this week: <strong>$29.99</strong>.`;
  const cta       = es ? `💎 Activar PRIME Annual — $29.99` : `💎 Unlock PRIME Annual — $29.99`;
  const fine      = es ? `Oferta válida hasta el 18 de noviembre. Pago en USDC desde tu billetera.` : `Offer valid through Nov 18. Payment in USDC from your wallet.`;
  const url       = 'https://pnptv.app/subscribe?plan=wallet-prime-activation';

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${headline}</title>
</head>
<body style="margin:0;padding:0;background:#0a0a0a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0a;padding:32px 16px;">
  <tr><td align="center">
  <table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#111;border-radius:16px;overflow:hidden;border:1px solid #222;">

    <!-- Header -->
    <tr><td style="background:linear-gradient(135deg,#1a1a2e,#16213e,#0f3460);padding:32px;text-align:center;border-bottom:1px solid #333;">
      <div style="font-size:40px;margin-bottom:10px;">💎</div>
      <div style="color:#e2c97e;font-size:11px;font-weight:700;letter-spacing:3px;text-transform:uppercase;margin-bottom:8px;">Wallet Awakening</div>
      <div style="color:#fff;font-size:24px;font-weight:800;letter-spacing:-0.5px;line-height:1.2;">${headline}</div>
      <div style="color:#e2c97e;font-size:16px;font-weight:600;margin-top:8px;">${subhead}</div>
    </td></tr>

    <!-- Body -->
    <tr><td style="padding:32px;">
      <p style="color:#d4d4d8;font-size:15px;line-height:1.7;margin:0 0 16px;">${body1}</p>
      <p style="color:#d4d4d8;font-size:15px;line-height:1.7;margin:0 0 28px;">${body2}</p>

      <!-- CTA button -->
      <table width="100%" cellpadding="0" cellspacing="0">
        <tr><td align="center" style="padding:4px 0 28px;">
          <a href="${url}"
             style="display:inline-block;background:linear-gradient(135deg,#b8860b,#daa520,#b8860b);color:#000;font-weight:800;font-size:16px;padding:18px 44px;border-radius:12px;text-decoration:none;letter-spacing:0.3px;box-shadow:0 4px 20px rgba(218,165,32,0.4);">
            ${cta}
          </a>
        </td></tr>
      </table>

      <p style="color:#52525b;font-size:12px;text-align:center;margin:0 0 8px;">${fine}</p>
      <p style="color:#3f3f46;font-size:12px;text-align:center;margin:0;">— Santino &amp; Lex</p>
    </td></tr>

    <!-- Footer -->
    <tr><td style="border-top:1px solid #1f1f1f;padding:16px 32px;text-align:center;">
      <p style="color:#3f3f46;font-size:11px;margin:0;">
        PNPtv! &middot; <a href="https://pnptv.app" style="color:#3f3f46;">pnptv.app</a>
        &middot; <a href="mailto:support@pnptv.app?subject=unsubscribe" style="color:#3f3f46;">Unsubscribe</a>
      </p>
    </td></tr>

  </table>
  </td></tr>
</table>
</body>
</html>`;
}

function htmlSilver({ balance, lang }) {
  const es = lang === 'es';
  const headline  = es ? `Tu billetera tiene ${fmt(balance)} USDC` : `Your wallet has ${fmt(balance)} USDC`;
  const subhead   = es ? '2× tokens Rush — solo esta semana' : '2× Rush tokens — this week only';
  const body1     = es
    ? `Tienes <strong>${fmt(balance)} USDC</strong> en tu billetera de PNPtv esperando. Esta semana, si los usas para comprar tokens Rush, recibes el <strong>doble</strong> — 12 tokens por cada $1 en vez de 6.`
    : `You have <strong>${fmt(balance)} USDC</strong> sitting in your PNPtv wallet. This week, spending it on Rush tokens gets you <strong>double</strong> — 12 tokens per $1 instead of 6.`;
  const body2     = es
    ? `Úsalos para propinas, contenido exclusivo, llamadas privadas — lo que quieras.`
    : `Use them for tips, exclusive content, private calls — anything on the platform.`;
  const cta       = es ? `💫 Obtener 2× Tokens Rush` : `💫 Get 2× Rush Tokens`;
  const fine      = es ? `Oferta válida hasta el 18 de noviembre. Solo para tu billetera existente.` : `Offer valid through Nov 18. Only for your existing wallet balance.`;
  const url       = 'https://pnptv.app/subscribe?plan=wallet-rush-2x';

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${headline}</title>
</head>
<body style="margin:0;padding:0;background:#0a0a0a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0a;padding:32px 16px;">
  <tr><td align="center">
  <table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#111;border-radius:16px;overflow:hidden;border:1px solid #222;">

    <!-- Header -->
    <tr><td style="background:linear-gradient(135deg,#1e1b4b,#312e81,#4c1d95);padding:32px;text-align:center;border-bottom:1px solid #333;">
      <div style="font-size:40px;margin-bottom:10px;">💫</div>
      <div style="color:#a78bfa;font-size:11px;font-weight:700;letter-spacing:3px;text-transform:uppercase;margin-bottom:8px;">Wallet Awakening</div>
      <div style="color:#fff;font-size:24px;font-weight:800;letter-spacing:-0.5px;line-height:1.2;">${headline}</div>
      <div style="color:#a78bfa;font-size:16px;font-weight:600;margin-top:8px;">${subhead}</div>
    </td></tr>

    <!-- Body -->
    <tr><td style="padding:32px;">
      <p style="color:#d4d4d8;font-size:15px;line-height:1.7;margin:0 0 16px;">${body1}</p>
      <p style="color:#d4d4d8;font-size:15px;line-height:1.7;margin:0 0 28px;">${body2}</p>

      <!-- CTA button -->
      <table width="100%" cellpadding="0" cellspacing="0">
        <tr><td align="center" style="padding:4px 0 28px;">
          <a href="${url}"
             style="display:inline-block;background:linear-gradient(135deg,#7c3aed,#8b5cf6,#7c3aed);color:#fff;font-weight:800;font-size:16px;padding:18px 44px;border-radius:12px;text-decoration:none;letter-spacing:0.3px;box-shadow:0 4px 20px rgba(139,92,246,0.4);">
            ${cta}
          </a>
        </td></tr>
      </table>

      <p style="color:#52525b;font-size:12px;text-align:center;margin:0 0 8px;">${fine}</p>
      <p style="color:#3f3f46;font-size:12px;text-align:center;margin:0;">— Santino &amp; Lex</p>
    </td></tr>

    <!-- Footer -->
    <tr><td style="border-top:1px solid #1f1f1f;padding:16px 32px;text-align:center;">
      <p style="color:#3f3f46;font-size:11px;margin:0;">
        PNPtv! &middot; <a href="https://pnptv.app" style="color:#3f3f46;">pnptv.app</a>
        &middot; <a href="mailto:support@pnptv.app?subject=unsubscribe" style="color:#3f3f46;">Unsubscribe</a>
      </p>
    </td></tr>

  </table>
  </td></tr>
</table>
</body>
</html>`;
}

function textGold({ balance, lang }) {
  const es = lang === 'es';
  return es
    ? `Tu billetera de PNPtv tiene ${fmt(balance)} USDC.\n\nEsta semana: activa 1 año completo de PRIME por solo $29.99 usando el saldo de tu billetera. Sin tarjeta, sin pasos extra.\n\n💎 ACTIVAR PRIME ANNUAL → https://pnptv.app/subscribe?plan=wallet-prime-activation\n\nOferta válida hasta el 18 de noviembre.\n\n— Santino & Lex`
    : `Your PNPtv wallet has ${fmt(balance)} USDC.\n\nThis week: unlock 1 full year of PRIME for just $29.99 using your wallet balance. No card, no extra steps.\n\n💎 UNLOCK PRIME ANNUAL → https://pnptv.app/subscribe?plan=wallet-prime-activation\n\nOffer valid through Nov 18.\n\n— Santino & Lex`;
}

function textSilver({ balance, lang }) {
  const es = lang === 'es';
  return es
    ? `Tu billetera de PNPtv tiene ${fmt(balance)} USDC.\n\nEsta semana: gasta tu saldo en tokens Rush y obtén el DOBLE — 12 tokens por $1 en vez de 6.\n\n💫 OBTENER 2× TOKENS → https://pnptv.app/subscribe?plan=wallet-rush-2x\n\nOferta válida hasta el 18 de noviembre.\n\n— Santino & Lex`
    : `Your PNPtv wallet has ${fmt(balance)} USDC.\n\nThis week: spend your balance on Rush tokens and get DOUBLE — 12 tokens per $1 instead of 6.\n\n💫 GET 2× RUSH TOKENS → https://pnptv.app/subscribe?plan=wallet-rush-2x\n\nOffer valid through Nov 18.\n\n— Santino & Lex`;
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log(`\n═ ${BROADCAST_ID}${DRY_RUN ? ' [DRY RUN]' : ''} ═\n`);

  // Load all 26 funded wallet users from DB
  const { rows: users } = await pool.query(`
    SELECT id, email, COALESCE(language, 'en') AS language, username
      FROM users
     WHERE wallet_address IS NOT NULL
       AND email IS NOT NULL AND email <> ''
       AND is_active = true
       AND role != 'banned'
       AND (username IS NULL OR username NOT LIKE 'deleted_%')
  `);
  console.log(`Users with wallet + email in DB: ${users.length}`);

  // Fetch their offers from Redis (only process users who have an active offer key)
  const targets = [];
  for (const u of users) {
    const raw = await redis.get(`wallet-offer:${u.id}`);
    if (!raw) continue;
    let offer;
    try { offer = JSON.parse(raw); } catch { continue; }
    if (!offer.tier) continue;
    targets.push({ ...u, tier: offer.tier, balance: offer.balanceUsd, lang: resolveLang(u.language) });
  }

  const gold   = targets.filter(u => u.tier === 'gold');
  const silver = targets.filter(u => u.tier === 'silver');
  console.log(`Targets with active offer: ${targets.length} (gold: ${gold.length}, silver: ${silver.length})`);

  // Dedup — skip users already emailed for this campaign
  const { rows: sentRows } = await pool.query(`
    SELECT recipient_id FROM direct_messages
     WHERE sender_id = $1 AND meta->>'broadcastId' = $2
  `, [SENDER_ID, BROADCAST_ID]);
  const alreadySent = new Set(sentRows.map(r => r.recipient_id));
  const toSend = targets.filter(u => !alreadySent.has(u.id));
  console.log(`Already sent: ${alreadySent.size} · New: ${toSend.length}\n`);

  if (DRY_RUN) {
    console.log('── Sample emails ──\n');
    for (const u of toSend.slice(0, 3)) {
      const isGold = u.tier === 'gold';
      console.log(`[${u.tier.toUpperCase()}] ${u.email} (${u.lang}) ${fmt(u.balance)}`);
      console.log('Subject:', isGold
        ? (u.lang === 'es' ? `💎 ${fmt(u.balance)} en tu billetera → 1 año de PRIME por $29.99` : `💎 ${fmt(u.balance)} in your wallet → 1 year of PRIME for $29.99`)
        : (u.lang === 'es' ? `💫 ${fmt(u.balance)} en tu billetera → 2× tokens Rush` : `💫 ${fmt(u.balance)} in your wallet → 2× Rush tokens`));
      console.log('CTA URL:', isGold
        ? 'https://pnptv.app/subscribe?plan=wallet-prime-activation'
        : 'https://pnptv.app/subscribe?plan=wallet-rush-2x');
      console.log('');
    }
    console.log(`Would send ${toSend.length} emails. Remove --dry-run to fire.\n`);
    await pool.end(); redis.disconnect(); return;
  }

  if (!toSend.length) {
    console.log('Nothing to send.');
    await pool.end(); redis.disconnect(); return;
  }

  let sent = 0, errors = 0;
  const meta = JSON.stringify({ broadcastId: BROADCAST_ID });

  for (const u of toSend) {
    const isGold  = u.tier === 'gold';
    const subject = isGold
      ? (u.lang === 'es'
        ? `💎 ${fmt(u.balance)} en tu billetera → 1 año de PRIME por $29.99`
        : `💎 ${fmt(u.balance)} in your wallet → 1 year of PRIME for $29.99`)
      : (u.lang === 'es'
        ? `💫 ${fmt(u.balance)} en tu billetera → 2× tokens Rush`
        : `💫 ${fmt(u.balance)} in your wallet → 2× Rush tokens`);
    const html = isGold ? htmlGold(u) : htmlSilver(u);
    const text = isGold ? textGold(u) : textSilver(u);

    try {
      await transport.sendMail({
        from:    'Santino @ PNPtv <noreply@pnptv.app>',
        to:      u.email,
        subject,
        text,
        html,
        headers: {
          'X-Broadcast-ID':  BROADCAST_ID,
          'X-User-ID':       u.id,
          'List-Unsubscribe':'<mailto:support@pnptv.app?subject=unsubscribe>',
        },
      });
      sent++;

      // Log to direct_messages so dedup works on re-run
      await pool.query(
        `INSERT INTO direct_messages (sender_id, recipient_id, content, meta)
         VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT DO NOTHING`,
        [SENDER_ID, u.id, `[email] ${subject}`, meta]
      );

      console.log(`  ✓ [${u.tier}] ${u.email}`);
    } catch (err) {
      errors++;
      console.error(`  ✗ ${u.email}: ${err.message}`);
    }
    await sleep(DELAY_MS);
  }

  console.log(`\n═ done — sent: ${sent}, errors: ${errors} ═\n`);
  await pool.end();
  redis.disconnect();
}

main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
