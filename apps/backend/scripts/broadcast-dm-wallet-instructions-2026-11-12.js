#!/usr/bin/env node
'use strict';
/**
 * broadcast-dm-wallet-instructions-2026-11-12.js
 * "Wallet Awakening — follow-up" — personalized DM with 4-step instructions.
 *
 * Builds on broadcast-wallet-activation-2026-11-11.js: reads tier + balance
 * from the Redis `wallet-offer:*` keys that campaign already wrote (no
 * on-chain re-scan). New broadcastId so dedup is independent from message #1.
 *
 * Audience:  all 26 funded wallet holders (3 gold + 23 silver)
 * Preview:   Santino (8599671840) + Lex (8f5f4dd1-7bdb-4571-b026-e09d91113c91)
 * Sender:    @SantinoFurioso (8599671840)
 *
 * CLI:
 *   --dry-run  print audience + copy, no DB writes
 */

const path = require('path');
const fs   = require('fs');

const BACKEND = fs.existsSync(path.join(__dirname, '../config/postgres.js'))
  ? path.resolve(__dirname, '..')
  : '/app/apps/backend';
const NM_ROOT = fs.existsSync(path.join(BACKEND, 'node_modules/dotenv'))
  ? path.join(BACKEND, 'node_modules')
  : path.join(BACKEND, '../../node_modules');
const nm = (pkg) => require(path.join(NM_ROOT, pkg));

try { nm('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { nm('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query, initializePostgres } = require(path.join(BACKEND, 'config/postgres'));
const { getRedis }                  = require(path.join(BACKEND, 'config/redis'));

const DRY_RUN      = process.argv.includes('--dry-run');
const SENDER_ID    = '8599671840';
const BROADCAST_ID = 'wallet-instructions-2026-11-12';
const BATCH_SIZE   = 200;
const FORCE_PREVIEW = ['8599671840', '8f5f4dd1-7bdb-4571-b026-e09d91113c91'];

const resolveLang = (raw) => (String(raw || '').toLowerCase().startsWith('es') ? 'es' : 'en');
const fmtBal      = (n) => '$' + Number(n).toFixed(2);

// ── Copy ──────────────────────────────────────────────────────────────────────

const COPY = {
  gold: {
    en: (bal) => `Hey 💎

Your PNPtv wallet has ${bal} USDC — let's put it to work.

For $29.99 you unlock 1 full year of PRIME, paid straight from your wallet. No card, no on-ramp, nothing else needed.

Here's exactly how (30 seconds):

1. Tap the link below
2. PRIME Annual is already pre-selected ($29.99)
3. Tap "Pay" — your wallet confirms the USDC transfer
4. Done — 1 year of PRIME unlocked instantly

👉 https://pnptv.app/subscribe?plan=wallet-prime-activation

Normally $99.99. For you, this week only: $29.99.

— Santino`,

    es: (bal) => `Hola 💎

Tu billetera de PNPtv tiene ${bal} USDC — vamos a ponerla a trabajar.

Por $29.99 activas 1 año completo de PRIME, pagado directamente desde tu billetera. Sin tarjeta, sin recargas, sin nada más.

Así se hace (30 segundos):

1. Toca el enlace de abajo
2. PRIME Anual ya está preseleccionado ($29.99)
3. Toca "Pagar" — tu billetera confirma la transferencia USDC
4. Listo — 1 año de PRIME activado al instante

👉 https://pnptv.app/subscribe?plan=wallet-prime-activation

Precio normal $99.99. Para ti, solo esta semana: $29.99.

— Santino`,
  },

  silver: {
    en: (bal) => `Hey 💫

Your PNPtv wallet has ${bal} USDC sitting there — and this week it's worth DOUBLE.

Spend any part of it on Rush tokens and you get 12 tokens per $1 instead of 6. Use them for tips, exclusive content, private calls — anything on the platform.

Here's exactly how (30 seconds):

1. Tap the link below
2. Pick any token package (whatever amount feels right)
3. Tap "Pay" — your wallet confirms the USDC transfer
4. Tokens land in your Rush balance instantly — DOUBLED

👉 https://pnptv.app/subscribe?plan=wallet-rush-2x

Offer ends Nov 18.

— Santino`,

    es: (bal) => `Hola 💫

Tu billetera de PNPtv tiene ${bal} USDC ahí quieto — y esta semana vale el DOBLE.

Gasta cualquier parte en tokens Rush y recibes 12 tokens por cada $1 en vez de 6. Úsalos para propinas, contenido exclusivo, llamadas privadas — lo que quieras.

Así se hace (30 segundos):

1. Toca el enlace de abajo
2. Elige cualquier paquete de tokens (el monto que quieras)
3. Toca "Pagar" — tu billetera confirma la transferencia USDC
4. Los tokens aparecen en tu balance Rush al instante — DUPLICADOS

👉 https://pnptv.app/subscribe?plan=wallet-rush-2x

La oferta termina el 18 de noviembre.

— Santino`,
  },
};

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log(`\n═ ${BROADCAST_ID}${DRY_RUN ? ' [DRY RUN]' : ''} ═\n`);

  initializePostgres();
  const redis = getRedis();

  // 1. Load all wallet-offer keys from Redis — the funded audience
  const keyPrefix = process.env.REDIS_KEY_PREFIX || 'pnpapp:';
  const scanPattern = `${keyPrefix}wallet-offer:*`;
  const stream = redis.scanStream({ match: scanPattern, count: 100 });
  const rawKeys = [];
  await new Promise((resolve, reject) => {
    stream.on('data', (keys) => rawKeys.push(...keys));
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  if (!rawKeys.length) { console.log('No wallet-offer keys found. Abort.'); process.exit(0); }

  // ioredis `get` auto-prefixes, so we strip the prefix to query via the client.
  const userIds = rawKeys.map((k) => k.slice(keyPrefix.length).replace(/^wallet-offer:/, ''));
  console.log(`Found ${userIds.length} funded wallet offer keys\n`);

  // 2. Fetch each offer value + join to DB for language.
  //    ioredis auto-prepends keyPrefix on .get(), so pass the un-prefixed key.
  const offers = [];
  for (const uid of userIds) {
    const raw = await redis.get(`wallet-offer:${uid}`);
    if (!raw) continue;
    let o;
    try { o = JSON.parse(raw); } catch { continue; }
    if (!o.tier || !['gold', 'silver'].includes(o.tier)) continue;
    offers.push({ userId: uid, tier: o.tier, balanceUsd: Number(o.balanceUsd) });
  }

  const { rows: userRows } = await query(`
    SELECT id, COALESCE(language, 'en') AS language, username
      FROM users
     WHERE id = ANY($1::text[])
       AND COALESCE(is_active, true) = true
       AND role != 'banned'
       AND (username IS NULL OR username NOT LIKE 'deleted_%')
  `, [offers.map((o) => o.userId)]);
  const byId = new Map(userRows.map((r) => [r.id, r]));

  const targets = [];
  for (const o of offers) {
    const u = byId.get(o.userId);
    if (!u) continue; // user deleted or banned
    targets.push({
      id:         o.userId,
      tier:       o.tier,
      balanceUsd: o.balanceUsd,
      language:   resolveLang(u.language),
      username:   u.username,
    });
  }

  const gold   = targets.filter((t) => t.tier === 'gold');
  const silver = targets.filter((t) => t.tier === 'silver');
  console.log(`Active audience: ${targets.length} (gold: ${gold.length}, silver: ${silver.length})`);

  // 3. Dedup against prior sends in THIS campaign
  const { rows: alreadyRows } = await query(`
    SELECT recipient_id FROM direct_messages
     WHERE sender_id = $1 AND meta->>'broadcastId' LIKE $2
  `, [SENDER_ID, `${BROADCAST_ID}%`]);
  const alreadySent = new Set(alreadyRows.map((r) => r.recipient_id));

  const organic = targets.filter((t) => !FORCE_PREVIEW.includes(t.id) && !alreadySent.has(t.id));

  // 4. Force-preview rows (always English, gold copy, $0 placeholder)
  const previewRows = FORCE_PREVIEW
    .filter((id) => !alreadySent.has(id))
    .map((id) => ({
      id, tier: 'gold', balanceUsd: 0, language: 'en',
      username: '[preview]', _isPreview: true,
    }));

  const allTargets = [...previewRows, ...organic];
  console.log(`Already sent: ${alreadySent.size} · preview: ${previewRows.length} · organic: ${organic.length}`);

  if (!allTargets.length) {
    console.log('Nothing to send.');
    process.exit(0);
  }

  if (DRY_RUN) {
    console.log('\n── Sample copy ──\n');
    const sampleGold   = allTargets.find((t) => t.tier === 'gold'   && !t._isPreview);
    const sampleSilver = allTargets.find((t) => t.tier === 'silver' && !t._isPreview);

    if (sampleGold) {
      console.log(`[GOLD @${sampleGold.username || '—'} ${fmtBal(sampleGold.balanceUsd)} ${sampleGold.language}]`);
      console.log(COPY.gold[sampleGold.language](fmtBal(sampleGold.balanceUsd)));
      console.log('');
    }
    if (sampleSilver) {
      console.log(`[SILVER @${sampleSilver.username || '—'} ${fmtBal(sampleSilver.balanceUsd)} ${sampleSilver.language}]`);
      console.log(COPY.silver[sampleSilver.language](fmtBal(sampleSilver.balanceUsd)));
      console.log('');
    }

    console.log('── Audience breakdown ──');
    const byLangTier = new Map();
    for (const t of allTargets) {
      const k = `${t.tier}-${t.language}${t._isPreview ? '-preview' : ''}`;
      byLangTier.set(k, (byLangTier.get(k) || 0) + 1);
    }
    for (const [k, n] of [...byLangTier.entries()].sort()) console.log(`  ${k}: ${n}`);
    console.log(`\nWould send ${allTargets.length} DMs. Remove --dry-run to fire.\n`);
    process.exit(0);
  }

  // 5. Fire DMs
  const meta = JSON.stringify({ broadcastId: BROADCAST_ID });
  let totalInserted = 0;

  for (let i = 0; i < allTargets.length; i += BATCH_SIZE) {
    const batch = allTargets.slice(i, i + BATCH_SIZE);
    const insertedBatch = [];

    for (const t of batch) {
      const balFmt = t._isPreview ? '[preview]' : fmtBal(t.balanceUsd);
      const content = t._isPreview
        ? COPY.gold.en(balFmt)
        : COPY[t.tier][t.language](balFmt);

      try {
        const { rows: ins } = await query(`
          INSERT INTO direct_messages (sender_id, recipient_id, content, meta)
          VALUES ($1, $2, $3, $4::jsonb)
          RETURNING id, recipient_id
        `, [SENDER_ID, t.id, content, meta]);
        if (ins.length) insertedBatch.push(ins[0]);
      } catch (err) {
        console.error(`  DM insert error for ${t.id}: ${err.message}`);
      }
    }

    if (insertedBatch.length) {
      try {
        await query(`
          INSERT INTO dm_threads (user_a, user_b, last_message, last_message_at, unread_for_a, unread_for_b, last_message_id)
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
            unread_for_a    = dm_threads.unread_for_a + CASE WHEN dm_threads.user_a = $1 THEN 0 ELSE 1 END,
            unread_for_b    = dm_threads.unread_for_b + CASE WHEN dm_threads.user_a = $1 THEN 1 ELSE 0 END
        `, [
          SENDER_ID,
          'How to use your wallet balance 🔑',
          insertedBatch.map((r) => r.id),
          insertedBatch.map((r) => r.recipient_id),
        ]);
      } catch (err) {
        console.error(`  dm_threads upsert error: ${err.message}`);
      }
    }

    totalInserted += insertedBatch.length;
    console.log(`  batch ${Math.ceil((i + 1) / BATCH_SIZE)}: inserted ${insertedBatch.length} (total ${totalInserted}/${allTargets.length})`);
  }

  console.log(`\n═ done — ${totalInserted} DMs inserted ═\n`);
  process.exit(0);
}

main().catch((err) => { console.error('Fatal:', err); process.exit(1); });
