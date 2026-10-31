#!/usr/bin/env node
'use strict';

/**
 * email-orphan-activate-20261031.js
 *
 * Sends a single email per orphan checkout_payment (pnptv_user_id IS NULL):
 *  - Receipt/invoice PDF attached
 *  - Clear instructions to sign in / create a PNPtv account with the same
 *    email they used at checkout so the subscription activates automatically
 *
 * Run once in an isolated container:
 *   docker run --rm --env-file <(docker exec pnptv-bot printenv | grep -v '^PATH=') \
 *     -v /opt/pnptvapp:/opt/pnptvapp \
 *     pnptv-bot:latest node /opt/pnptvapp/apps/backend/scripts/email-orphan-activate-20261031.js
 *
 * Safe to run once — suppression check prevents re-sending to bounced addresses.
 * Does NOT re-claim entitlements (auto-claim fires on login).
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');

try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch (_) {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch (_) {}

const { Pool } = require('pg');
const EmailService = require(path.join(BACKEND, 'services/emailservice'));
const InvoiceService = require(path.join(BACKEND, 'services/invoiceservice'));

const pool = new Pool({
  host: process.env.POSTGRES_HOST || 'pg-pnptv',
  port: parseInt(process.env.POSTGRES_PORT || '5432', 10),
  database: process.env.POSTGRES_DATABASE || 'pnptvbot',
  user: process.env.POSTGRES_USER || 'pnptvbot',
  password: process.env.POSTGRES_PASSWORD,
  max: 3,
});

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function formatUsd(n) {
  return '$' + parseFloat(n).toFixed(2);
}

function formatDate(d) {
  return new Date(d).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
}

function buildHtml({ email, planLabel, amountStr, purchaseDateStr, txId, receiptNum }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body{font-family:Arial,sans-serif;background:#f4f4f4;margin:0;padding:0}
  .wrap{max-width:600px;margin:20px auto;background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 2px 10px rgba(0,0,0,.1)}
  .hdr{background:#1C1C1E;padding:24px 30px;text-align:center}
  .hdr h1{color:#fff;margin:0;font-size:24px}.hdr span{color:#D4007A}
  .alert{background:#fff3cd;border-left:4px solid #ffc107;padding:16px 20px;margin:0}
  .alert p{margin:6px 0;font-size:14px;color:#333}
  .body{padding:28px 30px}
  .steps{background:#f8f9fa;border-radius:6px;padding:18px 22px;margin:20px 0}
  .steps ol{margin:8px 0;padding-left:20px}
  .steps li{margin:8px 0;font-size:14px;color:#333}
  .steps li strong{color:#1C1C1E}
  .receipt{border:1px solid #e5e5e5;border-radius:6px;overflow:hidden;margin:20px 0}
  .receipt-hdr{background:#1C1C1E;color:#fff;padding:10px 16px;font-size:13px;font-weight:bold}
  .receipt table{width:100%;border-collapse:collapse}
  .receipt td{padding:9px 16px;font-size:13px;border-bottom:1px solid #f0f0f0}
  .receipt tr:last-child td{border-bottom:none}
  .receipt td:first-child{color:#666;width:45%}
  .receipt td:last-child{color:#1C1C1E;font-weight:bold}
  .btn{display:inline-block;margin:8px 0;padding:13px 32px;background:#D4007A;color:#fff !important;text-decoration:none;border-radius:6px;font-size:15px;font-weight:bold}
  .note{font-size:12px;color:#888;margin-top:6px}
  .ftr{text-align:center;padding:20px;color:#999;font-size:11px;border-top:1px solid #eee}
</style>
</head>
<body>
<div class="wrap">
  <div class="hdr">
    <h1><span>PNPtv</span></h1>
  </div>

  <div class="alert">
    <p>⚠️ <strong>Action needed:</strong> your subscription is waiting to be activated.</p>
    <p>Your payment was received — but we couldn't link it to a PNPtv account. Follow the steps below and it will activate automatically.</p>
  </div>

  <div class="body">
    <h2 style="margin-top:0;font-size:18px;color:#1C1C1E">Activate your subscription</h2>

    <div class="steps">
      <p style="margin:0 0 8px;font-size:14px;font-weight:bold;color:#1C1C1E">Two-minute setup:</p>
      <ol>
        <li>Go to <strong>pnptv.app</strong></li>
        <li>Sign in — or create a free account — using <strong>${email}</strong> (the exact email you used when you paid)</li>
        <li>Your <strong>${planLabel}</strong> subscription activates instantly</li>
      </ol>
    </div>

    <p style="text-align:center">
      <a class="btn" href="https://pnptv.app/?activate=1">Go to PNPtv &rarr;</a>
    </p>
    <p class="note" style="text-align:center">Already have an account with a different email? Go to <strong>Settings → Email</strong> and add <strong>${email}</strong> as your email address.</p>

    <hr style="border:none;border-top:1px solid #eee;margin:28px 0">

    <div class="receipt">
      <div class="receipt-hdr">Receipt</div>
      <table>
        <tr><td>Plan</td><td>${planLabel}</td></tr>
        <tr><td>Amount</td><td>${amountStr}</td></tr>
        <tr><td>Date</td><td>${purchaseDateStr}</td></tr>
        <tr><td>Receipt #</td><td>${receiptNum}</td></tr>
        <tr><td>Transaction ID</td><td style="word-break:break-all;font-size:11px">${txId}</td></tr>
      </table>
    </div>

    <p style="font-size:13px;color:#555">Your invoice PDF is attached to this email. Questions? Reply here or email <a href="mailto:support@pnptv.app">support@pnptv.app</a>.</p>
  </div>

  <div class="ftr">
    &copy; ${new Date().getFullYear()} PNPtv &mdash; Amplify Insights LLC &mdash; California, USA<br>
    <a href="https://pnptv.app" style="color:#D4007A;text-decoration:none">pnptv.app</a>
  </div>
</div>
</body>
</html>`;
}

async function main() {
  const { rows } = await pool.query(`
    SELECT cp.id,
           cp.buyer_email,
           cp.amount_usd,
           cp.plan_id,
           cp.tx_hash,
           cp.created_at,
           p.display_name
    FROM checkout_payments cp
    LEFT JOIN plans p ON p.id = cp.plan_id
    WHERE cp.pnptv_user_id IS NULL
    ORDER BY cp.created_at
  `);

  console.log(`Found ${rows.length} orphan payment(s). Sending activation + receipt emails...\n`);

  let sent = 0;
  let skipped = 0;
  let errors = 0;

  for (const row of rows) {
    const email = row.buyer_email;
    const planLabel = row.display_name || row.plan_id;
    const amountStr = formatUsd(row.amount_usd);
    const purchaseDateStr = formatDate(row.created_at);
    const txId = row.tx_hash || `PNP-${row.id}`;
    const receiptNum = `PNP-${String(row.id).padStart(5, '0')}`;

    try {
      const suppressed = await EmailService.isSuppressed(email);
      if (suppressed) {
        console.log(`[SKIP] ${email} — address is suppressed (id=${row.id})`);
        skipped++;
        await sleep(1500);
        continue;
      }

      // Generate invoice PDF
      let invoicePdf = null;
      try {
        const inv = await InvoiceService.generateInvoice({
          invoiceNumber: receiptNum,
          customerName: email,
          planName: planLabel,
          amount: parseFloat(row.amount_usd),
          currency: 'USD',
          provider: 'privy_checkout_usdc',
          transactionId: txId,
          purchaseDate: new Date(row.created_at),
          expiryDate: null,
          language: 'en',
        });
        invoicePdf = inv.buffer;
      } catch (pdfErr) {
        console.warn(`  [PDF WARN] ${email}: ${pdfErr.message} — sending without attachment`);
      }

      const html = buildHtml({ email, planLabel, amountStr, purchaseDateStr, txId, receiptNum });

      await EmailService.send({
        to: email,
        subject: `Activate your PNPtv subscription — ${planLabel} receipt`,
        html,
        attachments: invoicePdf
          ? [{ filename: `pnptv-receipt-${receiptNum}.pdf`, content: invoicePdf, contentType: 'application/pdf' }]
          : [],
      });

      console.log(`[OK]   ${email} — ${planLabel} ${amountStr} (id=${row.id})`);
      sent++;
    } catch (err) {
      console.error(`[ERR]  ${email} — ${err.message} (id=${row.id})`);
      errors++;
    }

    await sleep(2000);
  }

  console.log(`\nDone. sent=${sent} skipped=${skipped} errors=${errors}`);
  await pool.end();
}

main().catch(err => { console.error(err); process.exit(1); });
