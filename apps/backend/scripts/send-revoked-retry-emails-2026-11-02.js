#!/usr/bin/env node
/**
 * One-off: email the 9 users whose entitlements were revoked by
 * audit-legacy-unverified-2026-11-02.js — their checkout never settled
 * on-chain. Same Template B as the earlier failed-checkout retry email.
 */
const emailService = require('../services/emailService');

const BCC = 'CARLOSJIMENEZMANRIQUE@gmail.com';
const FROM = 'PNPtv! <noreply@pnptv.app>';
const REPLY_TO = 'support@pnptv.app';

const RECIPIENTS = [
  { email: 'grediagaarmando@outlook.com',  plan: 'Diamond pass' },
  { email: 'sockscallyben@gmail.com',       plan: 'Lifetime membership' },
  { email: 'halualani91@gmail.com',         plan: 'Monthly membership' },
  { email: 'joshua.duke@icloud.com',        plan: 'Monthly pass' },
  { email: 'jonfigue1987@gmail.com',        plan: 'Diamond pass' },
  { email: 'amarokw94@gmail.com',           plan: 'Prime week pass' },
  { email: 'lukin4fun4me69@gmail.com',      plan: 'Lifetime Prime' },
  { email: 'kaseymkollins2020@gmail.com',   plan: 'Prime week pass' },
  { email: 'clunk.grouses-3u@icloud.com',   plan: 'Prime week pass' },
];

function html(plan) {
  return `
<p>Hey —</p>
<p>Your ${plan} checkout didn't go through — no charge on your end. The access is still waiting whenever you want it.</p>
<p>Give it another shot: <a href="https://pnptv.app/subscribe">pnptv.app/subscribe</a></p>
<p>Need a hand? Hit reply and we'll walk you through it.</p>
<p>— PNPtv team</p>`.trim();
}

function text(plan) {
  return [
    'Hey —',
    '',
    `Your ${plan} checkout didn't go through — no charge on your end. The access is still waiting whenever you want it.`,
    '',
    'Give it another shot: https://pnptv.app/subscribe',
    '',
    'Need a hand? Hit reply and we\'ll walk you through it.',
    '',
    '— PNPtv team',
  ].join('\n');
}

async function sendOne({ to, plan }) {
  const transporter = emailService.transporters?.pnptv;
  if (!transporter) throw new Error('pnptv transporter not configured');
  const info = await transporter.sendMail({
    from: FROM,
    to,
    bcc: BCC,
    replyTo: REPLY_TO,
    subject: 'Still want in? Your checkout didn\'t complete',
    html: html(plan),
    text: text(plan),
  });
  return info;
}

async function main() {
  const results = { sent: 0, errors: [] };
  for (const u of RECIPIENTS) {
    try {
      const info = await sendOne(u);
      results.sent++;
      console.log('[sent]', u.email, info.messageId);
    } catch (err) {
      results.errors.push({ email: u.email, error: err.message });
      console.error('[FAIL]', u.email, err.message);
    }
  }
  console.log('\n=== SUMMARY ===');
  console.log(JSON.stringify(results, null, 2));
  process.exit(results.errors.length ? 1 : 0);
}

main().catch(err => { console.error('FATAL', err); process.exit(1); });
