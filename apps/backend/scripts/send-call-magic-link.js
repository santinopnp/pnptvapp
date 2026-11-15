#!/usr/bin/env node
'use strict';

/**
 * send-call-magic-link.js
 *
 * Generates a magic join URL for a /private-call booking and sends it to the
 * target user via Telegram DM, email, or Slack (or all three). Bypasses the
 * pnptv.app session requirement so users clicking from any browser can join.
 *
 * Usage:
 *   node scripts/send-call-magic-link.js \
 *     --booking <uuid> \
 *     --user <platform-user-id> \
 *     --channels tg,email,slack \
 *     --when "tonight 10:45 PM COT" \
 *     [--ttl 7200]            # seconds, default 2h
 *     [--dry-run]
 */

const path = require('path');
try { require('dotenv').config({ path: path.join(__dirname, '../../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(__dirname, '../../../.env.production'), override: true }); } catch {}

const magic = require('../services/callMagicLinkService');
const { Pool } = require('pg');

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => {
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = (arr[i + 1] && !arr[i + 1].startsWith('--')) ? arr[i + 1] : 'true';
      acc.push([key, val]);
    }
    return acc;
  }, [])
);

const bookingId = args.booking;
const userId    = args.user;
const channels  = (args.channels || 'tg,email,slack').split(',').map(s => s.trim()).filter(Boolean);
const when      = args.when || 'your scheduled time';
const ttlSec    = parseInt(args.ttl || '7200', 10);
const dryRun    = args['dry-run'] === 'true' || args.dry === 'true';

if (!bookingId || !userId) {
  console.error('Usage: --booking <uuid> --user <platform-id> [--channels tg,email,slack] [--when "..."] [--ttl 7200] [--dry-run]');
  process.exit(1);
}

async function main() {
  const pool = new Pool({
    host: process.env.POSTGRES_HOST,
    port: Number(process.env.POSTGRES_PORT || 5432),
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
    database: process.env.POSTGRES_DATABASE,
  });

  const { rows } = await pool.query(
    `SELECT u.id, u.telegram, u.email, u.first_name, u.username
       FROM users u WHERE u.id = $1 LIMIT 1`,
    [userId]
  );
  if (!rows[0]) { console.error('User not found:', userId); process.exit(1); }
  const u = rows[0];

  const { rows: bRows } = await pool.query(
    `SELECT id, creator_user_id, buyer_user_id, status FROM creator_service_bookings WHERE id = $1`,
    [bookingId]
  );
  if (!bRows[0]) { console.error('Booking not found:', bookingId); process.exit(1); }
  const b = bRows[0];

  const isParticipant = String(b.creator_user_id) === String(userId) || String(b.buyer_user_id) === String(userId);
  if (!isParticipant) {
    console.error(`User ${userId} is not a participant of booking ${bookingId}`);
    process.exit(1);
  }

  const token = magic.generate({ bookingId, userId, ttlSec });
  const base  = process.env.APP_PUBLIC_URL || 'https://pnptv.app';
  const url   = `${base}/private-call/${bookingId}?t=${token}`;
  const name  = u.first_name || u.username || 'there';

  console.log(`\n── magic link for ${name} (${userId}) ──`);
  console.log(`booking: ${bookingId}`);
  console.log(`url: ${url}`);
  console.log(`ttl: ${ttlSec}s (${Math.round(ttlSec/60)} min)`);
  console.log(`channels: ${channels.join(', ')}`);
  if (dryRun) { console.log('\n(dry run — no send)\n'); await pool.end(); return; }

  // ── Telegram ────────────────────────────────────────────────────────────
  if (channels.includes('tg') && u.telegram) {
    const TOK = process.env.BOT_TOKEN;
    const text = `Hi ${name} — your private call link for ${when}:\n\n${url}\n\n(Tap the link; it auto-admits you — no login needed.)`;
    const r = await fetch(`https://api.telegram.org/bot${TOK}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: u.telegram, text, disable_web_page_preview: false }),
    });
    const j = await r.json();
    console.log(j.ok ? `  ✓ telegram → ${u.telegram} (msg ${j.result.message_id})` : `  ✗ telegram: ${j.description}`);
  } else if (channels.includes('tg')) {
    console.log(`  — telegram skipped (no telegram id on user)`);
  }

  // ── Email ──────────────────────────────────────────────────────────────
  if (channels.includes('email') && u.email) {
    const nodemailer = require('nodemailer');
    const smtp = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.hostinger.com',
      port: Number(process.env.SMTP_PORT || 587),
      secure: false,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD },
    });
    const info = await smtp.sendMail({
      from: process.env.SMTP_FROM || 'PNPtv! <noreply@pnptv.app>',
      to: u.email,
      subject: `Your PNPtv private call — ${when}`,
      text: `Hi ${name},\n\nYour private call link for ${when}:\n\n${url}\n\nOpen in any browser; the link auto-admits you (no sign-in needed). Allow camera + mic when prompted.\n\n—PNPtv`,
    });
    console.log(`  ✓ email → ${u.email} (${info.messageId})`);
  } else if (channels.includes('email')) {
    console.log(`  — email skipped (no email on user)`);
  }

  // ── Slack ──────────────────────────────────────────────────────────────
  if (channels.includes('slack') && args.slackUserId) {
    const TOK = process.env.SLACK_BOT_TOKEN;
    const open = await fetch('https://slack.com/api/conversations.open', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${TOK}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ users: args.slackUserId }),
    }).then(r => r.json());
    if (open.ok) {
      const post = await fetch('https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${TOK}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: open.channel.id, text: `Private call link for ${when}:\n${url}`, unfurl_links: false }),
      }).then(r => r.json());
      console.log(post.ok ? `  ✓ slack → ${args.slackUserId} (ts ${post.ts})` : `  ✗ slack: ${post.error}`);
    } else {
      console.log(`  ✗ slack open failed: ${open.error}`);
    }
  }

  await pool.end();
  console.log('');
}

main().catch(e => { console.error('FATAL', e); process.exit(1); });
