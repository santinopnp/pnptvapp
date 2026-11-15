// DSN bounce processor
//
// Polls noreply@pnptv.app INBOX for new RFC 3464 / Outlook bounce notifications,
// extracts dead recipient addresses, classifies them, and routes permanent-user
// failures into the existing Redis suppression list used by emailservice.js.
//
// Cursor is kept in Redis (`email:dsn:last_uid`) so each run only processes
// new messages. First run is bounded by `sinceDays` to avoid scanning years
// of mail on cold start.
//
// Classifier matches the backfill from 2026-11-15 and the 2026-08-20 incident
// guardrails: NEVER auto-suppress on 4xx, 5.2.2, 5.4.*, 5.5.*, 5.7.*, or 554.

const { ImapFlow } = require('imapflow');
const emailService = require('./emailservice');
const logger = require('../utils/logger');

const PERM_RECIPIENT_STATUS = /^5\.(1\.(1|2|3|6|10)|2\.1)$/;
const PERM_SMTP = /^(550|551|553)\b/;
const SENDER_OR_TRANSIENT = /^(4\.|5\.(4|5|7)\.|5\.2\.2$|554\b|421\b|450\b|451\b|452\b)/;

const TYPO_DOMAINS_EXACT = new Set([
  'gamil.com','gmil.com','gmali.com','gnail.com','glail.com','gmaill.com','gmaii.com','gmail.co','gmail.cm',
  'yahooo.com','yahho.com','yaho.com','yahoo.cm','yahoo.co',
  'icloud.co','icoud.com','icluod.com','iclud.com',
  'hotmai.com','hotmial.com','hotmail.co','hotmail.cm','hotmal.com',
  'outlok.com','outllok.com','outlook.co','outlook.cm',
]);
const TYPO_DOMAIN_SUFFIXES = ['.con', '.cim', '.coom', '.comx', '.vom', '.cmo'];

function isTypoDomain(email) {
  const d = (email.split('@')[1] || '').toLowerCase();
  if (!d) return false;
  if (TYPO_DOMAINS_EXACT.has(d)) return true;
  for (const suf of TYPO_DOMAIN_SUFFIXES) if (d.endsWith(suf)) return true;
  return false;
}

function parseDsn(src) {
  const out = [];
  const re = /Final-Recipient:\s*(?:rfc822;\s*)?([^\s<>]+@[^\s<>]+)[\s\S]{0,400}?Status:\s*(\d\.\d+\.\d+)/gi;
  let m;
  while ((m = re.exec(src))) {
    out.push({ email: m[1].replace(/[<>,;]/g, '').toLowerCase(), status: m[2] });
  }
  const outlookRe = /([\w.\-+]+@[\w.\-]+\.\w+)[\s\S]{0,800}?(?:RecipientNotFound|does not exist|user unknown|no such user|address rejected|550\s+5\.1\.1|550\s+5\.1\.10)/gi;
  while ((m = outlookRe.exec(src))) {
    out.push({ email: m[1].toLowerCase(), status: '5.1.1' });
  }
  const diagRe = /Diagnostic-Code:\s*smtp;\s*(\d{3})\s*(\d\.\d+\.\d+)?/gi;
  const codes = [];
  while ((m = diagRe.exec(src))) codes.push({ smtp: m[1], status: m[2] });
  return out.map(o => ({ ...o, smtp: codes[0]?.smtp }));
}

function isPermanent(entry) {
  if (entry.status && PERM_RECIPIENT_STATUS.test(entry.status)) return true;
  if (entry.status && SENDER_OR_TRANSIENT.test(entry.status)) return false;
  if (entry.smtp && PERM_SMTP.test(entry.smtp)) return true;
  return false;
}

function shouldSuppress(entry) {
  if (isPermanent(entry)) return { yes: true, reason: `dsn-${entry.status || entry.smtp}` };
  if (isTypoDomain(entry.email)) return { yes: true, reason: 'typo-domain' };
  return { yes: false };
}

function _redis() {
  try {
    const { getRedis } = require('../config/redis');
    return getRedis();
  } catch { return null; }
}

/**
 * Run one DSN scan + suppression pass.
 *
 * @param {Object} [opts]
 * @param {number} [opts.sinceDays=30]   Cold-start window (first ever run).
 * @param {number} [opts.maxMessages=500] Hard cap per run to bound IMAP time.
 * @returns {Promise<{scanned:number, suppressed:number, alreadySuppressed:number, skipped:number, parseFailed:number}>}
 */
async function run(opts = {}) {
  const { sinceDays = 30, maxMessages = 500 } = opts;

  const user = process.env.PNPTV_SMTP_USER;
  const pass = process.env.PNPTV_SMTP_PASS;
  const host = process.env.IMAP_HOST || 'imap.hostinger.com';
  const port = parseInt(process.env.IMAP_PORT || '993', 10);
  if (!user || !pass) {
    logger.warn('[dsn-bounce] skipping — PNPTV_SMTP_USER/PASS not set');
    return { scanned: 0, suppressed: 0, alreadySuppressed: 0, skipped: 0, parseFailed: 0 };
  }

  const redis = _redis();
  // Simple lock — 10 min TTL — so overlapping runs don't duplicate work
  if (redis) {
    const got = await redis.set('email:dsn:lock', String(Date.now()), 'NX', 'EX', 600);
    if (!got) {
      logger.info('[dsn-bounce] skipping — another run holds the lock');
      return { scanned: 0, suppressed: 0, alreadySuppressed: 0, skipped: 0, parseFailed: 0 };
    }
  }

  const client = new ImapFlow({
    host, port, secure: true,
    auth: { user, pass },
    logger: false,
    socketTimeout: 60_000,
  });

  const result = { scanned: 0, suppressed: 0, alreadySuppressed: 0, skipped: 0, parseFailed: 0 };

  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      const lastUidRaw = redis ? await redis.get('email:dsn:last_uid') : null;
      const lastUid = lastUidRaw ? parseInt(lastUidRaw, 10) : 0;

      let uids;
      if (lastUid > 0) {
        // Incremental: search by UID range (inclusive)
        uids = await client.search({ uid: `${lastUid + 1}:*` });
      } else {
        // Cold start: scan last `sinceDays` of bounce-ish senders
        const since = new Date(Date.now() - sinceDays * 86400 * 1000);
        const sets = await Promise.all([
          client.search({ since, from: 'MAILER-DAEMON' }),
          client.search({ since, from: 'postmaster' }),
          client.search({ since, subject: 'Undelivered Mail Returned' }),
          client.search({ since, subject: 'Delivery Status Notification' }),
          client.search({ since, subject: 'Undeliverable' }),
        ]);
        const merged = new Set();
        sets.forEach(s => s.forEach(u => merged.add(u)));
        uids = [...merged];
      }

      uids.sort((a, b) => a - b);
      if (uids.length > maxMessages) uids = uids.slice(0, maxMessages);
      result.scanned = uids.length;

      if (!uids.length) {
        logger.info('[dsn-bounce] no new bounce messages to process', { lastUid });
        return result;
      }

      let highestUid = lastUid;
      for await (const msg of client.fetch(uids, { source: true, envelope: true, uid: true })) {
        if (msg.uid > highestUid) highestUid = msg.uid;
        const src = msg.source.toString('utf8');
        const entries = parseDsn(src);
        if (!entries.length) { result.parseFailed++; continue; }

        const seen = new Set();
        for (const e of entries) {
          if (seen.has(e.email)) continue;
          seen.add(e.email);
          if (/@pnptv\.app$/i.test(e.email)) continue; // never suppress our own domain

          const verdict = shouldSuppress(e);
          if (!verdict.yes) { result.skipped++; continue; }

          if (await emailService.isSuppressed(e.email)) {
            result.alreadySuppressed++;
            continue;
          }
          await emailService.suppress(e.email, verdict.reason);
          result.suppressed++;
        }
      }

      if (redis && highestUid > lastUid) {
        await redis.set('email:dsn:last_uid', String(highestUid));
      }
      logger.info('[dsn-bounce] run complete', { ...result, lastUidWas: lastUid, lastUidNow: highestUid });
    } finally {
      lock.release();
    }
  } catch (err) {
    logger.error('[dsn-bounce] run failed', { error: err.message });
    throw err;
  } finally {
    try { await client.logout(); } catch { /* ignore */ }
    if (redis) { try { await redis.del('email:dsn:lock'); } catch { /* ignore */ } }
  }

  return result;
}

module.exports = { run, parseDsn, isPermanent, isTypoDomain };
