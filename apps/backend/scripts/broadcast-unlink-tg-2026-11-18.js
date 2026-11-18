#!/usr/bin/env node
'use strict';

/**
 * broadcast-unlink-tg-2026-11-18.js  —  D0 of Telegram unlink migration
 *
 * Tells every Telegram-authenticated user with no email on file that sign-in
 * is moving to email, and invites them to add theirs now for a +50 Ru$h
 * migration bonus. Deadline: D14 (2026-12-02) when a non-dismissible modal
 * takes over; D30 soft cutover; D45 hard cutover.
 *
 * Channels: Telegram DM (primary) + push (small).
 * CTA: https://pnptv.app/settings/account?focus=email&campaign=unlink-tg-d0
 *
 * Reward: +50 Ru$h attribution is wired in routes.js (change-email) and
 * webAppController.js (addRecoveryEmail). Both read Redis set
 * `pnpapp:broadcast:dedup:unlink-tg-2026-11-18`. This script SADDs every
 * recipient to that set — the reward fires on first email-add.
 *
 * SAFETY:
 *   - Default behavior is --dry-run. You must pass --live AND set
 *     ALLOW_LIVE_BROADCAST=1 to perform any real sends.
 *   - `require()`ing this file does NOT trigger main() unless run as the
 *     entry script (see tail).
 *
 * Flags:
 *   --dry-run        (default) Print audience + sample copy, no sends
 *   --live           Explicit opt-in for real sends (requires env guard too)
 *   --limit N        Cap total targets
 *   --skip-dm        Skip Telegram DM leg
 *   --skip-push      Skip push leg
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');

try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query }  = require(path.join(BACKEND, 'config/postgres'));
const { getRedis, initializeRedis } = require(path.join(BACKEND, 'config/redis'));

const LIVE_FLAG = process.argv.includes('--live');
const DRY_RUN   = !LIVE_FLAG || process.env.ALLOW_LIVE_BROADCAST !== '1';
const SKIP_DM   = process.argv.includes('--skip-dm');
const SKIP_PUSH = process.argv.includes('--skip-push');
const limitArg  = process.argv.indexOf('--limit');
const LIMIT     = limitArg >= 0 ? parseInt(process.argv[limitArg + 1], 10) || 0 : 0;

const SENDER_ID        = '8552451957';
const CAMPAIGN         = 'unlink-tg-2026-11-18';
const REWARD_DEDUP_KEY = `pnpapp:broadcast:dedup:${CAMPAIGN}`;
const RUN_DEDUP_KEY    = `pnpapp:broadcast:run:${CAMPAIGN}`;
const BATCH_SIZE       = 200;

const CTA = 'https://pnptv.app/settings/account?focus=email&campaign=unlink-tg-d0';

const COPY = {
  en: `Add your email — keep your account forever

We're moving sign-in to email so your account stays with you, even if you change Telegram. Add yours now and we'll drop **+50 Ru$h 💎** into your wallet.

Takes 20 seconds:
${CTA}

— PNPtv!`,
  es: `Agrega tu email — mantén tu cuenta para siempre

Estamos moviendo el inicio de sesión al email para que tu cuenta sea tuya, pase lo que pase con Telegram. Agrega el tuyo ahora y te regalamos **+50 Ru$h 💎** al toque.

20 segundos:
${CTA}

— PNPtv!`,
};

const PUSH = {
  en: { title: 'Add your email — get +50 Ru$h', body: 'Sign-in is moving to email. One tap to secure your account.' },
  es: { title: 'Agrega tu email — +50 Ru$h', body: 'El login se muda al email. Un toque y aseguras tu cuenta.' },
};

const AUDIENCE_SQL = `
  SELECT u.id,
         u.telegram,
         COALESCE(u.language, 'en') AS language,
         EXISTS(SELECT 1 FROM push_subscriptions ps WHERE ps.user_id = u.id) AS has_push
    FROM users u
   WHERE (u.email IS NULL OR u.email = '')
     AND u.telegram IS NOT NULL
     AND COALESCE(u.is_active, true) = true
     AND u.role != 'banned'
     AND (u.username IS NULL OR u.username NOT LIKE 'deleted_%')
     AND u.id != $1
   ORDER BY u.created_at DESC
   ${LIMIT ? 'LIMIT ' + LIMIT : ''}
`;

const resolveLang = (raw) => (String(raw || '').toLowerCase().startsWith('es') ? 'es' : 'en');

async function main() {
  console.log(`\n== ${CAMPAIGN} ==`);
  console.log(` Sender  : ${SENDER_ID}`);
  console.log(` CTA     : ${CTA}`);
  console.log(` MODE    : ${DRY_RUN ? 'DRY RUN' : 'LIVE'}`);
  if (!DRY_RUN) console.log('   (--live flag + ALLOW_LIVE_BROADCAST=1 both present)');
  if (SKIP_DM)   console.log(' - Telegram DM skipped');
  if (SKIP_PUSH) console.log(' - Push skipped');
  if (LIMIT)     console.log(` - LIMIT=${LIMIT}`);

  initializeRedis();
  const redis = getRedis();
  if (!redis) throw new Error('Redis unavailable');

  const { rows: users } = await query(AUDIENCE_SQL, [SENDER_ID]);

  const alreadySent = await redis.smembers(RUN_DEDUP_KEY);
  const sentSet = new Set(alreadySent);
  const targets = users.filter((u) => !sentSet.has(String(u.id)));

  const stats = {
    audience: users.length,
    already_sent: sentSet.size,
    to_send: targets.length,
    with_telegram: targets.filter((u) => u.telegram && u.telegram.trim()).length,
    with_push:     targets.filter((u) => u.has_push).length,
    unreachable:   targets.filter((u) => !(u.telegram && u.telegram.trim()) && !u.has_push).length,
    by_lang:       { en: 0, es: 0 },
  };
  for (const u of targets) stats.by_lang[resolveLang(u.language)]++;

  console.log('\n Audience breakdown:');
  console.log(`   total telegram-only no-email : ${stats.audience}`);
  console.log(`   already-sent (dedup)         : ${stats.already_sent}`);
  console.log(`   to send this run             : ${stats.to_send}`);
  console.log(`     - with telegram DM         : ${stats.with_telegram}`);
  console.log(`     - with push                : ${stats.with_push}`);
  console.log(`     - unreachable              : ${stats.unreachable}`);
  console.log(`     - EN: ${stats.by_lang.en} / ES: ${stats.by_lang.es}`);

  if (DRY_RUN) {
    console.log('\n-- EN copy --\n' + COPY.en);
    console.log('\n-- ES copy --\n' + COPY.es);
    console.log('\n(dry run — no sends, no Redis writes)\n');
    console.log('To send for real: pass --live AND set ALLOW_LIVE_BROADCAST=1');
    process.exit(0);
  }

  if (!targets.length) {
    console.log('\n nothing to send\n');
    process.exit(0);
  }

  const PushSvc = SKIP_PUSH ? null : require(path.join(BACKEND, 'services/pushNotificationService'));
  const pushTargets = [];
  const dmTargets   = [];
  for (const u of targets) {
    const lang = resolveLang(u.language);
    if (u.has_push) pushTargets.push({ id: String(u.id), lang });
    if (u.telegram && u.telegram.trim()) dmTargets.push({ id: String(u.id), lang });
  }

  let inserted = 0;
  if (!SKIP_DM && dmTargets.length) {
    console.log(`\n ~ Telegram DM leg: ${dmTargets.length} recipients`);
    const dmByLang = { en: [], es: [] };
    for (const t of dmTargets) dmByLang[t.lang].push(t.id);
    for (const lang of ['en', 'es']) {
      const ids = dmByLang[lang];
      if (!ids.length) continue;
      const content = COPY[lang];
      for (let i = 0; i < ids.length; i += BATCH_SIZE) {
        const batch = ids.slice(i, i + BATCH_SIZE);
        const { rows: ins } = await query(`
          INSERT INTO direct_messages (sender_id, recipient_id, content, meta)
          SELECT $1, t.id, $2, $3::jsonb
            FROM unnest($4::text[]) AS t(id)
          RETURNING id, recipient_id
        `, [SENDER_ID, content, JSON.stringify({ broadcastId: CAMPAIGN }), batch]);
        inserted += ins.length;

        if (ins.length) {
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
        }

        const done = Math.min(i + BATCH_SIZE, ids.length);
        if (done % 1000 === 0 || done >= ids.length) console.log(`   [${lang}] ${done}/${ids.length}`);
      }
    }
    console.log(`   DM rows inserted: ${inserted}`);
  }

  let pushSent = 0;
  if (!SKIP_PUSH && pushTargets.length && PushSvc) {
    console.log(`\n ~ Push leg: ${pushTargets.length} recipients`);
    const grouped = { en: [], es: [] };
    for (const t of pushTargets) grouped[t.lang].push(t.id);
    for (const lang of ['en', 'es']) {
      if (!grouped[lang].length) continue;
      try {
        const n = await PushSvc.sendToUsers(grouped[lang], {
          title: PUSH[lang].title,
          body:  PUSH[lang].body,
          tag:   CAMPAIGN,
          url:   CTA,
        });
        pushSent += n;
        console.log(`   [${lang}] push delivered: ${n}/${grouped[lang].length}`);
      } catch (e) {
        console.error(`   [${lang}] push error:`, e.message);
      }
    }
  }

  const allIds = targets.map((u) => String(u.id));
  for (let i = 0; i < allIds.length; i += 500) {
    const chunk = allIds.slice(i, i + 500);
    await redis.sadd(RUN_DEDUP_KEY, ...chunk);
    await redis.sadd(REWARD_DEDUP_KEY, ...chunk);
  }
  await redis.expire(RUN_DEDUP_KEY, 21 * 86400);
  await redis.expire(REWARD_DEDUP_KEY, 60 * 86400);

  console.log(`\n== done ==`);
  console.log(`   DMs inserted : ${inserted}`);
  console.log(`   push sent    : ${pushSent}`);
  console.log(`   reward audience added to ${REWARD_DEDUP_KEY} (+50 Ru$h on first email)`);
  process.exit(0);
}

if (require.main === module) {
  main().catch((err) => { console.error('Fatal:', err); process.exit(1); });
}

module.exports = { main, CAMPAIGN, CTA };
