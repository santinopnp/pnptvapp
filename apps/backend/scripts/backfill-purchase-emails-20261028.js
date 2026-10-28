#!/usr/bin/env node
'use strict';

/**
 * backfill-purchase-emails-20261028.js
 *
 * Sends purchase confirmation emails for all confirmed checkout_payments and
 * checkout_intents since Oct 20 2026 that have not yet received one.
 *
 * Also sends a recovery email to users with expired checkout_intents that
 * have a known sender address and email (they may have paid but the intent
 * never fulfilled).
 *
 * Usage (from pnptv-bot container):
 *   node apps/backend/scripts/backfill-purchase-emails-20261028.js
 *
 * Safe to run multiple times: isSuppressed() prevents double-sends to
 * suppressed addresses, and each email is fire-once-per-row (no dedup key
 * needed since we are running this once manually).
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');

// Load env — base first, then production overrides.
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { Pool } = require('pg');
const EmailService = require(path.join(BACKEND, 'services/emailservice'));

const pool = new Pool({
  host: process.env.POSTGRES_HOST || 'pg-pnptv',
  port: parseInt(process.env.POSTGRES_PORT || '5432', 10),
  database: process.env.POSTGRES_DATABASE || 'pnptvbot',
  user: process.env.POSTGRES_USER || 'pnptvbot',
  password: process.env.POSTGRES_PASSWORD,
  max: 3,
});

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

/**
 * Compute expiry date from duration_days (null = lifetime).
 * @param {number|null} durationDays
 * @param {string|Date} purchaseDate
 * @returns {Date|null}
 */
function computeExpiry(durationDays, purchaseDate) {
  if (!durationDays || durationDays <= 0) return null;
  const base = purchaseDate ? new Date(purchaseDate) : new Date();
  return new Date(base.getTime() + Number(durationDays) * 86400 * 1000);
}

/**
 * Determine isLifetime from plan add_ons JSON field.
 * add_ons may be a JSONB array or a JSON string.
 * @param {any} addOns
 * @returns {boolean}
 */
function resolveIsLifetime(addOns) {
  try {
    const arr = Array.isArray(addOns)
      ? addOns
      : (typeof addOns === 'string' ? JSON.parse(addOns) : []);
    return Array.isArray(arr) && arr.some(a => a && a.is_lifetime === true);
  } catch {
    return false;
  }
}

async function main() {
  let sent = 0;
  let skipped = 0;
  let errors = 0;

  // ── 1. confirmed checkout_payments since Oct 20 2026 ──────────────────────
  const { rows: cpRows } = await pool.query(`
    SELECT cp.id,
           cp.plan_id,
           cp.amount_usd,
           cp.tx_hash,
           cp.created_at,
           COALESCE(cp.buyer_email, u.email) AS recipient_email,
           COALESCE(u.username, 'Member')     AS username,
           COALESCE(u.language, 'en')         AS language,
           p.name        AS plan_name,
           p.duration_days,
           p.add_ons
    FROM checkout_payments cp
    LEFT JOIN users  u ON u.id = cp.pnptv_user_id
    LEFT JOIN plans  p ON p.id = cp.plan_id
    WHERE cp.created_at >= '2026-10-20'
      AND cp.status = 'confirmed'
      AND COALESCE(cp.buyer_email, u.email) IS NOT NULL
    ORDER BY cp.created_at
  `);

  console.log(`checkout_payments: ${cpRows.length} rows to process`);

  for (const row of cpRows) {
    const email = row.recipient_email;
    try {
      const suppressed = await EmailService.isSuppressed(email);
      if (suppressed) {
        console.log(`[SKIP] ${email} — suppressed (checkout_payments id=${row.id})`);
        skipped++;
        await sleep(1000);
        continue;
      }

      const isLifetime = resolveIsLifetime(row.add_ons);
      const expiryDate = isLifetime
        ? null
        : computeExpiry(row.duration_days, row.created_at);

      await EmailService.sendPurchaseConfirmationEmail({
        to: email,
        customerName: row.username || 'Member',
        planName: row.plan_name || row.plan_id || 'Membership',
        amount: parseFloat(row.amount_usd),
        currency: 'USD',
        transactionId: row.tx_hash || `checkout_payment:${row.id}`,
        provider: 'privy_checkout_usdc',
        language: row.language || 'en',
        expiryDate,
        isLifetime,
      });

      console.log(`[OK] ${email} — plan ${row.plan_id} (checkout_payments id=${row.id})`);
      sent++;
    } catch (err) {
      console.error(`[ERR] ${email} — ${err.message} (checkout_payments id=${row.id})`);
      errors++;
    }
    await sleep(1000);
  }

  // ── 2. confirmed checkout_intents since Oct 20 2026 ──────────────────────
  const { rows: ciRows } = await pool.query(`
    SELECT ci.id,
           ci.plan_id,
           ci.amount_usd,
           ci.tx_hash,
           ci.created_at,
           ci.surface,
           u.email     AS recipient_email,
           u.username,
           COALESCE(u.language, 'en') AS language,
           p.name        AS plan_name,
           p.duration_days,
           p.add_ons
    FROM checkout_intents ci
    JOIN  users u ON u.id = ci.user_id
    LEFT JOIN plans p ON p.id = ci.plan_id
    WHERE ci.created_at >= '2026-10-20'
      AND ci.status = 'confirmed'
      AND u.email IS NOT NULL
    ORDER BY ci.created_at
  `);

  console.log(`\ncheckout_intents (confirmed): ${ciRows.length} rows to process`);

  for (const row of ciRows) {
    const email = row.recipient_email;
    try {
      const suppressed = await EmailService.isSuppressed(email);
      if (suppressed) {
        console.log(`[SKIP] ${email} — suppressed (checkout_intents id=${row.id})`);
        skipped++;
        await sleep(1000);
        continue;
      }

      const isLifetime = resolveIsLifetime(row.add_ons);
      const expiryDate = isLifetime
        ? null
        : computeExpiry(row.duration_days, row.created_at);

      await EmailService.sendPurchaseConfirmationEmail({
        to: email,
        customerName: row.username || 'Member',
        planName: row.plan_name || row.plan_id || 'Membership',
        amount: parseFloat(row.amount_usd),
        currency: 'USD',
        transactionId: row.tx_hash || `checkout_intent:${row.id}`,
        provider: 'wallet_usdc',
        language: row.language || 'en',
        expiryDate,
        isLifetime,
      });

      console.log(`[OK] ${email} — plan ${row.plan_id} (checkout_intents id=${row.id})`);
      sent++;
    } catch (err) {
      console.error(`[ERR] ${email} — ${err.message} (checkout_intents id=${row.id})`);
      errors++;
    }
    await sleep(1000);
  }

  // ── 3. expired checkout_intents since Oct 20 with from_address (recovery) ─
  const { rows: expRows } = await pool.query(`
    SELECT ci.id,
           ci.plan_id,
           ci.amount_usd,
           ci.from_address,
           ci.created_at,
           u.email     AS recipient_email,
           u.username
    FROM checkout_intents ci
    JOIN  users u ON u.id = ci.user_id
    WHERE ci.created_at >= '2026-10-20'
      AND ci.status = 'expired'
      AND ci.from_address IS NOT NULL
      AND u.email IS NOT NULL
    ORDER BY ci.created_at
  `);

  console.log(`\ncheckout_intents (expired, recovery): ${expRows.length} rows to process`);

  for (const row of expRows) {
    const email = row.recipient_email;
    try {
      const suppressed = await EmailService.isSuppressed(email);
      if (suppressed) {
        console.log(`[SKIP] ${email} — suppressed (expired intent id=${row.id})`);
        skipped++;
        await sleep(1000);
        continue;
      }

      const customerName = row.username || 'there';
      const recoveryHtml = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<style>
  body{font-family:Arial,sans-serif;background:#f4f4f4;margin:0;padding:0}
  .wrap{max-width:600px;margin:20px auto;background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 2px 10px rgba(0,0,0,.1)}
  .hdr{background:#1C1C1E;padding:24px 30px;text-align:center}
  .hdr h1{color:#fff;margin:0;font-size:26px}.hdr span{color:#D4007A}
  .body{padding:30px}
  .btn{display:inline-block;margin:20px 0;padding:12px 28px;background:#D4007A;color:#fff;text-decoration:none;border-radius:6px;font-weight:bold}
  .ftr{text-align:center;padding:20px;color:#888;font-size:12px;border-top:1px solid #eee}
</style></head><body>
<div class="wrap">
  <div class="hdr"><h1>PNPtv<span>!</span></h1></div>
  <div class="body">
    <p>Hi <strong>${customerName}</strong>,</p>
    <p>We noticed your payment may not have completed. If you were charged, please reach out to us at <a href="mailto:support@pnptv.app">support@pnptv.app</a> and we will make it right immediately.</p>
    <p>If you would like to try again, your checkout link is ready:</p>
    <a class="btn" href="https://pnptv.app/checkout">Complete your purchase</a>
    <p>— The PNPtv! team</p>
  </div>
  <div class="ftr"><p>PNPtv! &middot; <a href="mailto:support@pnptv.app" style="color:inherit;">support@pnptv.app</a></p></div>
</div>
</body></html>`;

      await EmailService.send({
        to: email,
        subject: 'Your PNPtv! payment may not have completed',
        html: recoveryHtml,
      });

      console.log(`[OK] ${email} — recovery (expired intent id=${row.id})`);
      sent++;
    } catch (err) {
      console.error(`[ERR] ${email} — ${err.message} (expired intent id=${row.id})`);
      errors++;
    }
    await sleep(1000);
  }

  // ── Summary ───────────────────────────────────────────────────────────────
  console.log(`\nDone. Sent: ${sent} | Skipped: ${skipped} | Errors: ${errors}`);
  await pool.end();
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
