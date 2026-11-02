#!/usr/bin/env node
/**
 * One-off: email the 9 users surfaced by the 2026-11-02 Privy checkout audit.
 *   - 5 unlinked `confirmed` payments → "finish registering to link" email
 *   - 4 `failed`/`failed_unconfirmed` → "retry checkout" email
 * BCCs CARLOSJIMENEZMANRIQUE@gmail.com so Santino sees what buyers receive.
 * Uses the transporter directly so we can set replyTo (emailService.send strips it).
 */
const emailService = require('../services/emailService');

const BCC = 'CARLOSJIMENEZMANRIQUE@gmail.com';
const FROM = 'PNPtv! <noreply@pnptv.app>';
const REPLY_TO = 'support@pnptv.app';

const UNLINKED = [
  { email: 'giancarlopatri@icloud.com' },
  { email: 'harmonymccord1023@icloud.com' },
  { email: 'portorrealmiguelangel301@gmail.com' },
  { email: 'sfztoparab@yahoo.com' },
  { email: 'lozenge_trisomy_2l@icloud.com' },
];

const FAILED = [
  { email: 'irvingjaag@gmail.com',       plan: 'Lifetime membership' },
  { email: 'caiiogyn@gmail.com',         plan: 'Monthly membership' },
  { email: 'moisesdgb92@gmail.com',      plan: 'Lifetime membership' },
  { email: 'wileecoyoteeok@icloud.com',  plan: 'Lifetime membership' },
];

const unlinkedHtml = `
<p>Hey —</p>
<p>Your $9.21 payment landed — thanks for grabbing your PNPtv membership.</p>
<p>One quick step to unlock access: <a href="https://pnptv.app/register">create your account</a> using this exact email. Under a minute, and your membership auto-links the moment you're in.</p>
<p>Snag? Hit reply and we'll fix it.</p>
<p>— PNPtv team</p>`.trim();

const unlinkedText = [
  'Hey —',
  '',
  'Your $9.21 payment landed — thanks for grabbing your PNPtv membership.',
  '',
  'One quick step to unlock access: create your account at https://pnptv.app/register using this exact email. Under a minute, and your membership auto-links the moment you\'re in.',
  '',
  'Snag? Hit reply and we\'ll fix it.',
  '',
  '— PNPtv team',
].join('\n');

function failedHtml(plan) {
  return `
<p>Hey —</p>
<p>Your ${plan} checkout didn't go through — no charge on your end. The access is still waiting whenever you want it.</p>
<p>Give it another shot: <a href="https://pnptv.app/subscribe">pnptv.app/subscribe</a></p>
<p>Need a hand? Hit reply and we'll walk you through it.</p>
<p>— PNPtv team</p>`.trim();
}

function failedText(plan) {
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

async function sendOne({ to, subject, html, text }) {
  const transporter = emailService.transporters?.pnptv;
  if (!transporter) throw new Error('pnptv transporter not configured');
  const info = await transporter.sendMail({
    from: FROM,
    to,
    bcc: BCC,
    replyTo: REPLY_TO,
    subject,
    html,
    text,
  });
  return info;
}

async function main() {
  const results = { sent: 0, errors: [] };

  for (const u of UNLINKED) {
    try {
      const info = await sendOne({
        to: u.email,
        subject: 'One quick step to unlock your membership',
        html: unlinkedHtml,
        text: unlinkedText,
      });
      results.sent++;
      console.log('[unlinked]', u.email, info.messageId);
    } catch (err) {
      results.errors.push({ email: u.email, error: err.message });
      console.error('[unlinked][FAIL]', u.email, err.message);
    }
  }

  for (const u of FAILED) {
    try {
      const info = await sendOne({
        to: u.email,
        subject: 'Still want in? Your checkout didn\'t complete',
        html: failedHtml(u.plan),
        text: failedText(u.plan),
      });
      results.sent++;
      console.log('[failed]', u.email, info.messageId);
    } catch (err) {
      results.errors.push({ email: u.email, error: err.message });
      console.error('[failed][FAIL]', u.email, err.message);
    }
  }

  console.log('\n=== SUMMARY ===');
  console.log(JSON.stringify(results, null, 2));
  process.exit(results.errors.length ? 1 : 0);
}

main().catch(err => { console.error('FATAL', err); process.exit(1); });
