'use strict';
/**
 * broadcast-email-lt100-100-2026-11-11.js
 * Sends Lifetime PRIME $100 email to all Privy checkout users who haven't bought yet.
 */

const https = require('https');
const nodemailer = require('nodemailer');
const { Pool } = require('pg');

const DRY_RUN = process.argv.includes('--dry-run');
const DELAY_MS = 1500;
const BROADCAST_ID = 'email-lt100-100-2026-11-11';

const PRIVY_APP_ID = process.env.VITE_PRIVY_CHECKOUT_APP_ID || process.env.PRIVY_CREATOR_APP_ID;
const PRIVY_APP_SECRET = process.env.PRIVY_CHECKOUT_APP_SECRET || process.env.PRIVY_CREATOR_APP_SECRET;

const pool = new Pool({
  host: process.env.POSTGRES_HOST || 'pg-pnptv',
  port: parseInt(process.env.POSTGRES_PORT || '5432'),
  database: process.env.POSTGRES_DATABASE || 'pnptvbot',
  user: process.env.POSTGRES_USER || 'pnptvbot',
  password: process.env.POSTGRES_PASSWORD,
  ssl: process.env.POSTGRES_SSL === 'true' ? { rejectUnauthorized: false } : false,
});

const transport = nodemailer.createTransport({
  host: process.env.PNPTV_SMTP_HOST || process.env.SMTP_HOST || 'smtp.hostinger.com',
  port: parseInt(process.env.PNPTV_SMTP_PORT || process.env.SMTP_PORT || '587'),
  secure: false,
  auth: {
    user: process.env.PNPTV_SMTP_USER || process.env.SMTP_USER || 'noreply@pnptv.app',
    pass: process.env.PNPTV_SMTP_PASS || process.env.SMTP_PASSWORD,
  },
});

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function privyRequest(path) {
  return new Promise((resolve, reject) => {
    const creds = Buffer.from(`${PRIVY_APP_ID}:${PRIVY_APP_SECRET}`).toString('base64');
    const req = https.request(new URL(`https://auth.privy.io${path}`), {
      method: 'GET',
      headers: { Authorization: `Basic ${creds}`, 'privy-app-id': PRIVY_APP_ID, 'Content-Type': 'application/json' },
    }, (res) => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch { reject(new Error(`Bad JSON: ${data.slice(0,200)}`)); } });
    });
    req.on('error', reject);
    req.end();
  });
}

async function getAllPrivyEmails() {
  const emails = new Set();
  let cursor = null;
  while (true) {
    const qs = cursor ? `?limit=100&cursor=${encodeURIComponent(cursor)}` : '?limit=100';
    const data = await privyRequest(`/api/v1/users${qs}`);
    const users = data.data || [];
    for (const user of users) {
      const ea = (user.linked_accounts || []).find(a => a.type === 'email');
      if (ea?.address) emails.add(ea.address.toLowerCase());
    }
    if (!data.next_cursor || users.length === 0) break;
    cursor = data.next_cursor;
    await sleep(200);
  }
  return [...emails];
}

async function getLifetimeBuyerEmails() {
  const { rows } = await pool.query(`
    SELECT LOWER(email) as email FROM users
    WHERE email IS NOT NULL AND tier IN ('lifetime','lifetime100') AND deleted_at IS NULL
  `);
  return new Set(rows.map(r => r.email));
}

function htmlEmail() {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>💎 Lifetime PRIME — $100</title>
</head>
<body style="margin:0;padding:0;background:#0a0a0a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0a;padding:32px 16px;">
  <tr><td align="center">
    <table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#111;border-radius:16px;overflow:hidden;border:1px solid #222;">

      <tr><td style="background:linear-gradient(135deg,#b45309,#92400e);padding:28px 32px;text-align:center;">
        <div style="font-size:36px;margin-bottom:8px;">💎</div>
        <div style="color:#fef3c7;font-size:22px;font-weight:800;letter-spacing:-0.5px;">Lifetime PRIME — $100</div>
        <div style="color:#fde68a;opacity:0.8;font-size:14px;margin-top:4px;">One payment. Forever.</div>
      </td></tr>

      <tr><td style="padding:32px;">
        <p style="color:#fff;font-size:20px;font-weight:700;margin:0 0 12px;">Get Santino &amp; Lex's full library for life.</p>
        <p style="color:#a1a1aa;font-size:15px;line-height:1.6;margin:0 0 8px;">
          Every video, every drop, every new release — forever.<br>
          No monthly fees. No renewals. Pay once and you're in for good.
        </p>
        <p style="color:#a1a1aa;font-size:15px;line-height:1.6;margin:0 0 24px;">
          We're building something special and your support keeps it alive.
        </p>

        <table width="100%" cellpadding="0" cellspacing="0">
          <tr><td align="center" style="padding:8px 0 24px;">
            <a href="https://pnptv.app/lifetime100"
               style="display:inline-block;background:#f59e0b;color:#000;font-weight:800;font-size:16px;padding:16px 40px;border-radius:12px;text-decoration:none;letter-spacing:0.3px;">
              💎 GET LIFETIME PRIME — $100
            </a>
          </td></tr>
        </table>

        <p style="color:#52525b;font-size:13px;text-align:center;margin:0;">
          One payment. No recurring fees. Yours forever.
        </p>
      </td></tr>

      <tr><td style="border-top:1px solid #222;padding:16px 32px;text-align:center;">
        <p style="color:#3f3f46;font-size:12px;margin:0;">
          PNPtv! · <a href="https://pnptv.app" style="color:#3f3f46;">pnptv.app</a>
        </p>
      </td></tr>

    </table>
  </td></tr>
</table>
</body>
</html>`;
}

function textEmail() {
  return `💎 Lifetime PRIME — $100

Get Santino & Lex's full library for life.

Every video, every drop, every new release — forever.
No monthly fees. No renewals. Pay once and you're in for good.

💎 GET LIFETIME PRIME → https://pnptv.app/lifetime100

One payment. No recurring fees. Yours forever.

— PNPtv!`;
}

async function main() {
  console.log(`[${BROADCAST_ID}] Starting${DRY_RUN ? ' DRY RUN' : ''}...`);

  const privyEmails = await getAllPrivyEmails();
  console.log(`[${BROADCAST_ID}] ${privyEmails.length} Privy emails fetched`);

  const lifetimeEmails = await getLifetimeBuyerEmails();
  console.log(`[${BROADCAST_ID}] ${lifetimeEmails.size} lifetime buyers excluded`);

  const targets = privyEmails.filter(e => !lifetimeEmails.has(e));
  console.log(`[${BROADCAST_ID}] Target audience: ${targets.length} emails`);

  if (DRY_RUN) {
    console.log('DRY RUN — sample:', targets.slice(0, 3));
    await pool.end(); return;
  }

  let sent = 0, errors = 0;

  for (const email of targets) {
    try {
      await transport.sendMail({
        from: 'PNPtv! <noreply@pnptv.app>',
        to: email,
        subject: '💎 Lifetime PRIME — $100. One payment, forever.',
        text: textEmail(),
        html: htmlEmail(),
        headers: {
          'X-Broadcast-ID': BROADCAST_ID,
          'List-Unsubscribe': '<mailto:support@pnptv.app?subject=unsubscribe>',
        },
      });
      sent++;
      if (sent % 25 === 0 || sent === 1) console.log(`[${BROADCAST_ID}] Progress: ${sent}/${targets.length} sent, ${errors} errors`);
      await sleep(DELAY_MS);
    } catch (err) {
      errors++;
      if (errors <= 5) console.error(`[${BROADCAST_ID}] Error for ${email}:`, err.message);
      await sleep(DELAY_MS);
    }
  }

  console.log(`[${BROADCAST_ID}] Done — sent: ${sent}, errors: ${errors}`);
  await pool.end();
}

main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
