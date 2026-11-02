#!/usr/bin/env node
/**
 * 2026-11-02 wallet-dust recovery campaign.
 *
 * 14 users have ≥$10 USDC stranded in their embedded Privy wallet (audit
 * found $718 total across 54 wallets, max single wallet $65.63). Offer them
 * +10% bonus Ru$h if they sweep now.
 *
 * Deep link: https://pnptv.app/?openWallet=1&walletBonus=rush10&utm_source=walletdust2026-11-02
 *
 * Delivery:
 *   - In-app DM from Santino (sender_id 8599671840) → always sent
 *   - Email to buyer email → when users.email present, BCC Santino personal
 *
 * Dry-run by default. Pass --execute to actually send.
 */
'use strict';
const path = require('path');
const { query } = require('../config/postgres');
const emailService = require('../services/emailService');

const EXECUTE = process.argv.includes('--execute');
const SANTINO_ID = '8599671840';
const BCC = 'CARLOSJIMENEZMANRIQUE@gmail.com';
const FROM = 'PNPtv! <noreply@pnptv.app>';
const REPLY_TO = 'support@pnptv.app';
// ?buy_rush=1 opens BuyTokensModal directly (sweep pill lives there).
// Old ?openWallet=1 opened WalletHomeSheet instead — Layout.tsx now handles
// both via the walletBonus detection fix, but new sends should use buy_rush=1.
const DEEP_LINK = 'https://pnptv.app/?buy_rush=1&walletBonus=rush10&utm_source=walletdust2026-11-02';

function dmText(usd, rush, bonus) {
  const total = rush + bonus;
  return [
    `Oye — tenés $${usd.toFixed(2)} USDC sin usar en tu wallet PNPtv.`,
    ``,
    `Canjéalos y te doy ${rush} Ru$h base + ${bonus} bonus (+10%) = ${total} Ru$h total.`,
    ``,
    `— Santino`,
  ].join('\n');
}

function dmMeta(usd, rush, bonus) {
  const total = rush + bonus;
  return {
    action: {
      type: 'buy-rush',
      amountUsd: usd,
      label: `Canjear ${total} Ru$h 💎`,
    },
  };
}

function emailHtml(firstName, usd, rush, bonus, total) {
  const greet = firstName ? firstName.trim() : 'hey';
  return `
<p>${greet} —</p>
<p>Noticed you have <strong>$${usd.toFixed(2)} USDC</strong> sitting in your PNPtv embedded wallet from an older top-up.</p>
<p>Convert it now and I'll throw in a <strong>+10% bonus</strong>:</p>
<ul>
  <li><strong>${rush}</strong> Ru$h base</li>
  <li><strong>+${bonus}</strong> Ru$h bonus (10% gift)</li>
  <li><strong>= ${total} Ru$h total</strong></li>
</ul>
<p><a href="${DEEP_LINK}" style="display:inline-block;padding:12px 24px;background:linear-gradient(135deg,#F59E0B,#D97706);color:#fff;text-decoration:none;border-radius:12px;font-weight:bold;">💎 Claim my ${total} Ru$h →</a></p>
<p>One click, you sign the transaction with your wallet, Ru$h hits your balance instantly.</p>
<p>— Santino</p>
`.trim();
}

function emailText(firstName, usd, rush, bonus, total) {
  const greet = firstName ? firstName.trim() : 'hey';
  return [
    `${greet} —`,
    ``,
    `Noticed you have $${usd.toFixed(2)} USDC sitting in your PNPtv embedded wallet from an older top-up.`,
    ``,
    `Convert it now and I'll throw in a +10% bonus:`,
    `  ${rush} Ru$h base`,
    `  +${bonus} Ru$h bonus`,
    `  = ${total} Ru$h total`,
    ``,
    `Claim here: ${DEEP_LINK}`,
    ``,
    `One click, you sign the tx with your wallet, Ru$h hits your balance instantly.`,
    ``,
    `— Santino`,
  ].join('\n');
}

async function sendEmail({ to, firstName, usd, rush, bonus, total }) {
  const transporter = emailService.transporters?.pnptv;
  if (!transporter) throw new Error('pnptv transporter not configured');
  return transporter.sendMail({
    from: FROM,
    to,
    bcc: BCC,
    replyTo: REPLY_TO,
    subject: `Your ${total} Ru$h are one click away — $${usd.toFixed(2)} wallet dust + 10% bonus`,
    html: emailHtml(firstName, usd, rush, bonus, total),
    text: emailText(firstName, usd, rush, bonus, total),
  });
}

const CAMPAIGN_TAG = 'walletdust2026-11-02'; // appears in DM + email body for dedup

async function hasAlreadyBeenDmd(recipientId) {
  // Covers both old format (URL in content) and new format (campaign in meta).
  const { rows } = await query(
    `SELECT 1 FROM direct_messages
      WHERE sender_id = $1 AND recipient_id = $2
        AND (content LIKE $3 OR meta->>'campaign' = $4)
      LIMIT 1`,
    [SANTINO_ID, String(recipientId), `%${CAMPAIGN_TAG}%`, CAMPAIGN_TAG]
  );
  return rows.length > 0;
}

async function sendDm({ recipientId, content, meta }) {
  if (await hasAlreadyBeenDmd(recipientId)) {
    return { id: null, skipped: 'already_dmd' };
  }
  const { rows } = await query(
    `INSERT INTO direct_messages (sender_id, recipient_id, content, is_read, created_at, meta)
     VALUES ($1, $2, $3, false, NOW(), $4::jsonb)
     RETURNING id`,
    [SANTINO_ID, String(recipientId), content, JSON.stringify(meta || null)]
  );
  return { id: rows[0].id, skipped: null };
}

async function main() {
  console.log(`Mode: ${EXECUTE ? 'EXECUTE' : 'DRY-RUN'}`);
  const { rows: targets } = await query(`
    SELECT u.id, u.username, u.email, u.first_name,
           (SELECT ROUND(SUM(total_usd_value)::numeric, 2) FROM wallet_balance_snapshot
              WHERE wallet_address = u.wallet_address
                AND run_id = (SELECT run_id FROM wallet_balance_snapshot ORDER BY checked_at DESC LIMIT 1)) as usd
      FROM users u
     WHERE u.wallet_address IS NOT NULL
       AND u.is_deleted IS NOT TRUE
       AND EXISTS (
         SELECT 1 FROM wallet_balance_snapshot
          WHERE wallet_address = u.wallet_address
            AND run_id = (SELECT run_id FROM wallet_balance_snapshot ORDER BY checked_at DESC LIMIT 1)
            AND total_usd_value >= 10
       )
     ORDER BY usd DESC
  `);

  console.log(`targets: ${targets.length}`);
  const summary = { dmSent: 0, dmSkipped: 0, emailSent: 0, emailSkipped: 0, errors: [] };

  for (const t of targets) {
    const usd = Number(t.usd);
    const rush = Math.floor(usd * 6);
    const bonus = Math.floor(rush * 0.10);
    const total = rush + bonus;
    const dm = dmText(usd, rush, bonus);
    const meta = { ...dmMeta(usd, rush, bonus), campaign: CAMPAIGN_TAG };

    console.log(`\n--- ${t.username} (${t.id}) | $${usd} → ${total} Ru$h`);
    console.log(`  email: ${t.email || '(none)'}`);

    // DM dedup is the single source of truth: if we DM'd already, we also
    // emailed in the same run — skip both on re-execute.
    const alreadyContacted = await hasAlreadyBeenDmd(t.id);

    if (EXECUTE) {
      if (alreadyContacted) {
        summary.dmSkipped++;
        console.log(`  [DM] skipped — already contacted`);
      } else {
        try {
          const dmResult = await sendDm({ recipientId: t.id, content: dm, meta });
          summary.dmSent++;
          console.log(`  [DM] sent id=${dmResult.id}`);
        } catch (err) {
          summary.errors.push({ user: t.id, kind: 'dm', error: err.message });
          console.error(`  [DM][FAIL] ${err.message}`);
        }
      }
    } else {
      console.log(`  [DM] ${alreadyContacted ? 'would SKIP (already contacted)' : 'would send'}`);
    }

    if (t.email) {
      if (EXECUTE) {
        if (alreadyContacted) {
          summary.emailSkipped++;
          console.log(`  [email] skipped — DM dedup caught re-run`);
        } else {
          try {
            const info = await sendEmail({ to: t.email, firstName: t.first_name, usd, rush, bonus, total });
            summary.emailSent++;
            console.log(`  [email] sent ${info.messageId}`);
          } catch (err) {
            summary.errors.push({ user: t.id, kind: 'email', error: err.message });
            console.error(`  [email][FAIL] ${err.message}`);
          }
        }
      } else {
        console.log(`  [email] ${alreadyContacted ? 'would SKIP (dedup)' : `would send to ${t.email}`}`);
      }
    } else {
      summary.emailSkipped++;
      console.log(`  [email] skipped — no email on file`);
    }
  }

  console.log('\n=== SUMMARY ===');
  console.log(JSON.stringify(summary, null, 2));
  if (!EXECUTE) {
    console.log('\nDRY-RUN complete. Re-run with --execute to send.');
  }
  process.exit(summary.errors.length ? 1 : 0);
}

main().catch(err => { console.error('FATAL', err); process.exit(1); });
