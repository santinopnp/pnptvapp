'use strict';

/**
 * Notify the 3 users whose lifetime grant was retroactively restored.
 * Short, warm, no bug mention, no payment-brand names. English only.
 * BCCs support@pnptv.app so Santino sees what users receive.
 */

const emailSvc = require('../services/emailservice');

const USERS = [
  { email: 'godhand2@gmail.com',           username: 'godhand',        planLabel: 'Lifetime 100' },
  { email: 'crisper.13drabber@icloud.com', username: 'BLKHORNYFLTOP1', planLabel: 'Founders Lifetime Pass' },
  { email: 'henrydaniel26@outlook.com',    username: 'BARIADITO',      planLabel: 'Founders Lifetime Pass' },
];

const SUBJECT = 'Your PNPtv lifetime access is live';

function bodyHtml({ username, planLabel }) {
  return `<p>Hey ${username},</p>
<p>Quick note from the team — your <strong>${planLabel}</strong> on PNPtv is active and locked in. Yours to keep, no clock ticking.</p>
<p>Jump back in: <a href="https://pnptv.app">https://pnptv.app</a></p>
<p>Thanks for being part of this.</p>
<p>— PNPtv</p>`;
}

async function main() {
  const BCC = 'support@pnptv.app';
  for (const u of USERS) {
    try {
      const html = bodyHtml(u);
      const res = await emailSvc.send({
        to: u.email,
        subject: SUBJECT,
        html,
        text: html.replace(/<[^>]+>/g, ''),
        bcc: BCC,
      });
      console.log(`  ${u.email} → ${res.mode || 'sent'} (${res.messageId || '-'})`);
    } catch (err) {
      console.error(`  ${u.email} FAILED: ${err.message}`);
    }
  }
  process.exit(0);
}

main().catch(e => { console.error('fatal:', e); process.exit(1); });
