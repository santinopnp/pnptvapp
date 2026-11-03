#!/usr/bin/env node
/**
 * 2026-11-03 — Telegram login disabled in Privy due to bot ID mismatch.
 * DM affected users (last_login_method = telegram/mini_app) asking them
 * to add an email so they can keep wallet access.
 *
 * Dry-run by default. Pass --execute to send.
 */
'use strict';
const { query } = require('../config/postgres');

const EXECUTE = process.argv.includes('--execute');
const CAMPAIGN = 'tg-login-disabled-2026-11-03';
const SANTINO_ID = '8599671840';
const SETTINGS_URL = 'https://pnptv.app/settings/account';

const TEXT = [
  `Hey — heads up from PNPtv!`,
  ``,
  `We had to temporarily disable "Login with Telegram" on the website while we fix a technical issue.`,
  ``,
  `To keep full access (including your wallet), please add an email to your account:`,
  `👉 ${SETTINGS_URL}`,
  ``,
  `One tap, then you can log in anywhere. — Santino`,
].join('\n');

const META = {
  campaign: CAMPAIGN,
  action: {
    type: 'open-url',
    url: SETTINGS_URL,
    label: 'Add my email →',
  },
};

async function alreadySent(recipientId) {
  const { rows } = await query(
    `SELECT 1 FROM direct_messages
      WHERE sender_id = $1 AND recipient_id = $2 AND meta->>'campaign' = $3
      LIMIT 1`,
    [SANTINO_ID, String(recipientId), CAMPAIGN]
  );
  return rows.length > 0;
}

async function sendDm(recipientId) {
  if (await alreadySent(recipientId)) return { skipped: true };
  const { rows } = await query(
    `INSERT INTO direct_messages (sender_id, recipient_id, content, is_read, created_at, meta)
     VALUES ($1, $2, $3, false, NOW(), $4::jsonb)
     RETURNING id`,
    [SANTINO_ID, String(recipientId), TEXT, JSON.stringify(META)]
  );
  return { id: rows[0].id, skipped: false };
}

async function main() {
  console.log(`Mode: ${EXECUTE ? 'EXECUTE' : 'DRY-RUN'}`);

  const { rows: targets } = await query(`
    SELECT id, username, email
      FROM users
     WHERE is_deleted IS NOT TRUE
       AND last_login_method IN ('telegram','mini_app')
       AND telegram IS NOT NULL
     ORDER BY id
  `);

  console.log(`targets: ${targets.length}`);
  const summary = { sent: 0, skipped: 0, errors: [] };

  for (const t of targets) {
    const already = await alreadySent(t.id);

    if (EXECUTE) {
      if (already) {
        summary.skipped++;
        continue;
      }
      try {
        await sendDm(t.id);
        summary.sent++;
        if (summary.sent % 100 === 0) console.log(`  sent ${summary.sent}…`);
      } catch (err) {
        summary.errors.push({ user: t.id, error: err.message });
        console.error(`  [FAIL] ${t.username} — ${err.message}`);
      }
    } else {
      if (already) summary.skipped++;
      else summary.sent++;
    }
  }

  console.log('\n=== SUMMARY ===');
  console.log(JSON.stringify(summary, null, 2));
  if (!EXECUTE) console.log('\nDRY-RUN — re-run with --execute to send.');
  process.exit(summary.errors.length ? 1 : 0);
}

main().catch(err => { console.error('FATAL', err); process.exit(1); });
