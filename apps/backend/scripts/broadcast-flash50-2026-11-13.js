#!/usr/bin/env node
'use strict';

/**
 * broadcast-flash50-2026-11-13.js
 *
 * 2-hour universal flash sale broadcast: Lifetime PRIME at $50.
 *
 * Audience: every active user, minus:
 *   • banned / is_active=false / deleted_* usernames
 *   • users who already have a lifetime prime entitlement
 *   • already-sent during this run (Redis dedup)
 *
 * Channels:
 *   • Telegram DM (primary — rows into direct_messages)
 *   • Push notification (secondary — all current subscribers)
 *
 * Flags:
 *   --dry-run      Print audience + sample copy, no sends
 *   --limit N      Cap total targets (dry-run audit or safety fire)
 *   --skip-dm      Skip TG DM leg
 *   --skip-push    Skip push leg
 *   --preview-only Send ONLY to Santino (QA) — no mass fire
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');

try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));
const { getRedis, initializeRedis } = require(path.join(BACKEND, 'config/redis'));

const DRY_RUN      = process.argv.includes('--dry-run');
const SKIP_DM      = process.argv.includes('--skip-dm');
const SKIP_PUSH    = process.argv.includes('--skip-push');
const PREVIEW_ONLY = process.argv.includes('--preview-only');
const limitArg     = process.argv.indexOf('--limit');
const LIMIT        = limitArg >= 0 ? parseInt(process.argv[limitArg + 1], 10) || 0 : 0;

const SENDER_ID    = '8552451957'; // @pnptv platform account
const SANTINO_ID   = '8599671840';
const CAMPAIGN     = 'flash50-2026-11-13';
const DEDUP_KEY    = `pnpapp:broadcast:dedup:${CAMPAIGN}`;
const BATCH_SIZE   = 200;

const CTA          = 'https://pnptv.app/subscribe?offer=flash50';
const HERO_MEDIA   = 'https://pnptv.app/broadcast/flash50-2026-10-13.jpg';

const COPY = {
  en: `⚡ 2 hours only — Lifetime PRIME $50

Full Santino library, every exclusive drop, every future upload — yours forever for one payment of $50.

Claim it now 👇
${CTA}

— PNPtv!`,
  es: `⚡ Solo 2 horas — PRIME de por vida $50

La biblioteca completa de Santino, cada estreno exclusivo, todo el contenido futuro — tuyo para siempre por un solo pago de $50.

Reclámalo ahora 👇
${CTA}

— PNPtv!`,
};

const PUSH = {
  en: { title: '⚡ Lifetime PRIME $50 — 2 hours only', body: 'Santino\'s full library + every future drop. One payment, forever.' },
  es: { title: '⚡ PRIME de por vida $50 — solo 2 horas', body: 'Librería completa de Santino + todo lo futuro. Un pago, para siempre.' },
};

const AUDIENCE_SQL = `
  SELECT u.id,
         u.telegram,
         COALESCE(u.language, 'en') AS language,
         EXISTS(SELECT 1 FROM push_subscriptions ps WHERE ps.user_id = u.id) AS has_push
    FROM users u
   WHERE COALESCE(u.is_active, true) = true
     AND u.role != 'banned'
     AND (u.username IS NULL OR u.username NOT LIKE 'deleted_%')
     AND u.id != $1
     AND NOT EXISTS(
       SELECT 1 FROM user_entitlements ue
        WHERE ue.user_id = u.id
          AND ue.add_on_id = 'prime'
          AND ue.is_lifetime = true
          AND ue.is_consumed = false
     )
   ORDER BY u.created_at DESC
   ${LIMIT ? 'LIMIT ' + LIMIT : ''}
`;

const resolveLang = (raw) => (String(raw || '').toLowerCase().startsWith('es') ? 'es' : 'en');

async function sendDmBatch(ids, content, meta) {
  const { rows: ins } = await query(`
    INSERT INTO direct_messages
      (sender_id, recipient_id, content, media_url, media_type, media_thumb_url, meta)
    SELECT $1, t.id, $2, $3, 'image', $3, $4::jsonb
      FROM unnest($5::text[]) AS t(id)
    RETURNING id, recipient_id
  `, [SENDER_ID, content, HERO_MEDIA, meta, ids]);
  if (!ins.length) return 0;
  await query(`
    INSERT INTO dm_threads (user_a, user_b, last_message, last_message_at,
                             unread_for_a, unread_for_b, last_message_id)
    SELECT LEAST($1, r.recipient_id), GREATEST($1, r.recipient_id),
           LEFT($2, 100), NOW(),
           CASE WHEN LEAST($1, r.recipient_id) = $1 THEN 0 ELSE 1 END,
           CASE WHEN LEAST($1, r.recipient_id) = $1 THEN 1 ELSE 0 END,
           r.id
      FROM unnest($3::bigint[], $4::text[]) AS r(id, recipient_id)
    ON CONFLICT (user_a, user_b) DO UPDATE SET
      last_message    = EXCLUDED.last_message,
      last_message_at = NOW(),
      last_message_id = EXCLUDED.last_message_id,
      unread_for_a    = dm_threads.unread_for_a
                        + CASE WHEN dm_threads.user_a = $1 THEN 0 ELSE 1 END,
      unread_for_b    = dm_threads.unread_for_b
                        + CASE WHEN dm_threads.user_a = $1 THEN 1 ELSE 0 END
  `, [SENDER_ID, content, ins.map((r) => r.id), ins.map((r) => r.recipient_id)]);
  return ins.length;
}

async function main() {
  console.log(`\n═ ${CAMPAIGN} ═`);
  console.log(` Sender  : ${SENDER_ID} (@pnptv)`);
  console.log(` CTA     : ${CTA}`);
  console.log(` Hero    : ${HERO_MEDIA}`);
  if (DRY_RUN)      console.log(' MODE: DRY RUN');
  if (PREVIEW_ONLY) console.log(' MODE: PREVIEW ONLY (Santino)');
  if (SKIP_DM)      console.log(' • Telegram DM skipped');
  if (SKIP_PUSH)    console.log(' • Push skipped');
  if (LIMIT)        console.log(` • LIMIT=${LIMIT}`);

  initializeRedis();
  const redis = getRedis();
  if (!redis) throw new Error('Redis unavailable');

  // ── PREVIEW ONLY → Santino's inbox, no mass ──
  if (PREVIEW_ONLY) {
    const { rows: s } = await query(`SELECT COALESCE(language, 'en') AS lang FROM users WHERE id = $1`, [SANTINO_ID]);
    const lang = resolveLang(s[0]?.lang);
    const content = `[PREVIEW · ${CAMPAIGN}]\n\n${COPY[lang]}`;
    const n = await sendDmBatch([SANTINO_ID], content, JSON.stringify({ broadcastId: CAMPAIGN + '-preview' }));
    console.log(`\n Preview DM to Santino inserted: ${n}`);
    console.log(' Review in your inbox then run WITHOUT --preview-only to fire.\n');
    process.exit(0);
  }

  const { rows: users } = await query(AUDIENCE_SQL, [SENDER_ID]);
  const alreadySent = await redis.smembers(DEDUP_KEY);
  const sentSet = new Set(alreadySent);
  const targets = users.filter((u) => !sentSet.has(String(u.id)));

  // Force-include Santino at the END (so he sees exactly what users get).
  const santinoInAudience = targets.some((u) => String(u.id) === SANTINO_ID);
  if (!santinoInAudience) {
    const { rows: s } = await query(`SELECT id, telegram, COALESCE(language, 'en') AS language,
      EXISTS(SELECT 1 FROM push_subscriptions ps WHERE ps.user_id = $1) AS has_push
       FROM users WHERE id = $1`, [SANTINO_ID]);
    if (s[0]) targets.push(s[0]);
  }

  const stats = { total: targets.length, with_telegram: 0, with_push: 0, by_lang: { en: 0, es: 0 } };
  for (const u of targets) {
    if (u.telegram && u.telegram.trim()) stats.with_telegram++;
    if (u.has_push) stats.with_push++;
    stats.by_lang[resolveLang(u.language)]++;
  }

  console.log('\n Audience breakdown:');
  console.log(`   total to send        : ${stats.total}`);
  console.log(`   • with telegram DM   : ${stats.with_telegram}`);
  console.log(`   • with push          : ${stats.with_push}`);
  console.log(`   • EN: ${stats.by_lang.en} · ES: ${stats.by_lang.es}`);

  if (DRY_RUN) {
    console.log('\n── EN copy ──\n' + COPY.en);
    console.log('\n── ES copy ──\n' + COPY.es);
    console.log('\n(dry run — no sends)\n');
    process.exit(0);
  }

  if (!targets.length) { console.log('\n nothing to send\n'); process.exit(0); }

  // ── Telegram DM leg ─────────────────────────────────────────────────────
  let inserted = 0;
  if (!SKIP_DM) {
    const byLang = { en: [], es: [] };
    for (const u of targets) {
      if (u.telegram && u.telegram.trim()) byLang[resolveLang(u.language)].push(String(u.id));
    }
    console.log(`\n ⇢ Telegram DM leg: ${byLang.en.length + byLang.es.length} recipients`);
    for (const lang of ['en', 'es']) {
      const ids = byLang[lang];
      if (!ids.length) continue;
      const meta = JSON.stringify({ broadcastId: CAMPAIGN });
      for (let i = 0; i < ids.length; i += BATCH_SIZE) {
        const batch = ids.slice(i, i + BATCH_SIZE);
        inserted += await sendDmBatch(batch, COPY[lang], meta);
        const done = Math.min(i + BATCH_SIZE, ids.length);
        if (done % 1000 === 0 || done >= ids.length) console.log(`   [${lang}] ${done}/${ids.length}`);
      }
    }
    console.log(`   DM rows inserted: ${inserted}`);
  }

  // ── Push leg ────────────────────────────────────────────────────────────
  let pushSent = 0;
  if (!SKIP_PUSH) {
    const PushSvc = require(path.join(BACKEND, 'services/pushNotificationService'));
    const byLang = { en: [], es: [] };
    for (const u of targets) if (u.has_push) byLang[resolveLang(u.language)].push(String(u.id));
    console.log(`\n ⇢ Push leg: ${byLang.en.length + byLang.es.length} recipients`);
    for (const lang of ['en', 'es']) {
      if (!byLang[lang].length) continue;
      try {
        const n = await PushSvc.sendToUsers(byLang[lang], {
          title: PUSH[lang].title,
          body:  PUSH[lang].body,
          tag:   CAMPAIGN,
          url:   CTA,
          image: HERO_MEDIA,
        });
        pushSent += n;
        console.log(`   [${lang}] push delivered: ${n}/${byLang[lang].length}`);
      } catch (e) {
        console.error(`   [${lang}] push error:`, e.message);
      }
    }
  }

  // ── Dedup set ──
  const allIds = targets.map((u) => String(u.id));
  for (let i = 0; i < allIds.length; i += 500) {
    const chunk = allIds.slice(i, i + 500);
    await redis.sadd(DEDUP_KEY, ...chunk);
  }
  await redis.expire(DEDUP_KEY, 7 * 86400);

  console.log(`\n═ done ═`);
  console.log(`   DMs inserted: ${inserted}`);
  console.log(`   push sent   : ${pushSent}`);
  process.exit(0);
}

main().catch((err) => { console.error('Fatal:', err); process.exit(1); });
