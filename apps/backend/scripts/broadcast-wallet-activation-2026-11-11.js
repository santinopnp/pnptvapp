#!/usr/bin/env node
'use strict';
/**
 * broadcast-wallet-activation-2026-11-11.js
 * "Wallet Awakening" campaign — DM + push to users with idle USDC in Privy wallets.
 *
 * Gold tier (≥$30): PRIME Annual for $29.99 paid from wallet (70% off)
 * Silver tier ($1–$29): Rush tokens 2× bonus (12 tokens/$1 instead of 6)
 *
 * Sender DMs: @SantinoFurioso (8599671840)
 * Force-preview: Santino (8599671840) + Lex (8f5f4dd1-7bdb-4571-b026-e09d91113c91)
 *
 * CLI flags:
 *   --dry-run    print tiers + copy, skip all DB/Redis writes
 *   --skip-push  send DMs only, no push notifications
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
const PushService                   = require(path.join(BACKEND, 'services/pushNotificationService'));

const { createPublicClient, http } = require('viem');
const viemChains = require('viem/chains');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const DRY_RUN      = process.argv.includes('--dry-run');
const SKIP_PUSH    = process.argv.includes('--skip-push');
const SENDER_ID    = '8599671840'; // @SantinoFurioso
const BROADCAST_ID = 'wallet-activation-2026-11-11';
const BATCH_SIZE   = 200;
const REDIS_TTL    = 604800; // 7 days

// Both Santino and Lex always receive a copy regardless of wallet balance.
// Language is forced to 'en' for preview recipients.
const FORCE_PREVIEW = ['8599671840', '8f5f4dd1-7bdb-4571-b026-e09d91113c91'];

// ---------------------------------------------------------------------------
// USDC multi-chain scan (copied verbatim from scan-funded-privy-wallets.js)
// ---------------------------------------------------------------------------
const USDC_BALANCE_ABI = [{
  inputs: [{ internalType: 'address', name: 'account', type: 'address' }],
  name: 'balanceOf',
  outputs: [{ internalType: 'uint256', name: '', type: 'uint256' }],
  stateMutability: 'view',
  type: 'function',
}];

const USDC_CHAINS = [
  { name: 'base',     chain: viemChains.base,     rpcHost: 'base-mainnet.g.alchemy.com',    fallback: 'https://mainnet.base.org',      address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
  { name: 'mainnet',  chain: viemChains.mainnet,  rpcHost: 'eth-mainnet.g.alchemy.com',     fallback: 'https://cloudflare-eth.com',    address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' },
  { name: 'polygon',  chain: viemChains.polygon,  rpcHost: 'polygon-mainnet.g.alchemy.com', fallback: 'https://polygon-rpc.com',       address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359' },
  { name: 'arbitrum', chain: viemChains.arbitrum, rpcHost: 'arb-mainnet.g.alchemy.com',     fallback: 'https://arb1.arbitrum.io/rpc',  address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' },
];

async function usdcBalance(address) {
  const key = process.env.ALCHEMY_API_KEY;
  const results = await Promise.allSettled(USDC_CHAINS.map(async (c) => {
    const rpc = key ? `https://${c.rpcHost}/v2/${key}` : c.fallback;
    const client = createPublicClient({ chain: c.chain, transport: http(rpc) });
    const raw = await client.readContract({
      address: c.address, abi: USDC_BALANCE_ABI, functionName: 'balanceOf', args: [address],
    });
    return { name: c.name, usd: Number(raw) / 1_000_000 };
  }));
  let total = 0;
  results.forEach((r) => {
    if (r.status === 'fulfilled') total += r.value.usd;
  });
  return total;
}

// ---------------------------------------------------------------------------
// Copy
// ---------------------------------------------------------------------------
const resolveLang = (raw) => (String(raw || '').toLowerCase().startsWith('es') ? 'es' : 'en');

const COPY = {
  gold: {
    en: (balanceUsd) => `Hey 💎

Your PNPtv wallet has ${balanceUsd} USDC — and we have something special for you.

For this week only: unlock 1 full year of PRIME for just $29.99 using the balance already in your wallet. That's 70% off, and you don't need to add a card or anything new.

Tap below and your wallet does the rest 🔑

https://pnptv.app/subscribe?plan=wallet-prime-activation

— Santino & Lex`,

    es: (balanceUsd) => `Hey 💎

Tu billetera de PNPtv tiene ${balanceUsd} USDC — y tenemos algo especial para ti.

Solo por esta semana: activa 1 año completo de PRIME por solo $29.99 usando el saldo que ya tienes en tu billetera. Es 70% de descuento y no necesitas agregar ninguna tarjeta.

Toca abajo y tu billetera hace el resto 🔑

https://pnptv.app/subscribe?plan=wallet-prime-activation

— Santino & Lex`,
  },

  silver: {
    en: (balanceUsd) => `Hey 💫

Your PNPtv wallet has ${balanceUsd} USDC sitting there waiting.

This week only: spend your wallet balance on Rush tokens and get 2× the tokens — 12 tokens per $1 instead of the normal 6. That's double the content, double the tips, double everything.

https://pnptv.app/subscribe?plan=wallet-rush-2x

— Santino & Lex`,

    es: (balanceUsd) => `Hey 💫

Tu billetera de PNPtv tiene ${balanceUsd} USDC esperándote.

Solo esta semana: usa tu saldo en tokens Rush y recibe el doble — 12 tokens por $1 en vez de los 6 normales. El doble de contenido, el doble de propinas, el doble de todo.

https://pnptv.app/subscribe?plan=wallet-rush-2x

— Santino & Lex`,
  },
};

const PUSH = {
  gold: {
    title: '💎 1 Year of PRIME for $29.99',
    body:  'Your wallet has funds — unlock PRIME Annual this week only.',
    url:   'https://pnptv.app/subscribe?plan=wallet-prime-activation',
    icon:  'https://pnptv.app/app-icon-192.png',
    tag:   'wallet-activation-gold',
  },
  silver: {
    title: '💫 2× Rush Tokens — This Week Only',
    body:  'Your wallet has funds. Spend them and get double Rush tokens.',
    url:   'https://pnptv.app/subscribe?plan=wallet-rush-2x',
    icon:  'https://pnptv.app/app-icon-192.png',
    tag:   'wallet-activation-silver',
  },
};

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  console.log(`\n═ ${BROADCAST_ID} ${DRY_RUN ? '[DRY RUN]' : ''} ═\n`);

  initializePostgres();

  // 1. Fetch wallet-holding users
  const { rows: users } = await query(`
    SELECT id, username, first_name, COALESCE(language, 'en') AS language, wallet_address
      FROM users
     WHERE wallet_address IS NOT NULL
       AND COALESCE(is_active, true) = true
       AND role != 'banned'
       AND (username IS NULL OR username NOT LIKE 'deleted_%')
     ORDER BY id
  `);

  console.log(`Found ${users.length} users with wallet addresses. Scanning USDC balances...\n`);

  // 2. Scan on-chain balances and bucket users
  const gold   = []; // balance >= 30
  const silver = []; // balance >= 1 and < 30
  let scanned  = 0;

  for (const u of users) {
    try {
      const total = await usdcBalance(u.wallet_address);
      scanned++;
      if (total >= 30) {
        gold.push({ ...u, balanceUsd: total });
      } else if (total >= 1) {
        silver.push({ ...u, balanceUsd: total });
      }
      if (scanned % 10 === 0) {
        console.log(`  ${scanned}/${users.length} scanned — gold: ${gold.length}, silver: ${silver.length}`);
      }
    } catch (err) {
      console.error(`  scan error for ${u.id} / ${u.wallet_address}: ${err.message}`);
    }
  }

  console.log(`\nScan complete: ${gold.length} gold (≥$30), ${silver.length} silver ($1–$29)\n`);

  if (DRY_RUN) {
    console.log('── GOLD users ──');
    for (const u of gold) {
      const bal = `$${u.balanceUsd.toFixed(2)}`;
      const lang = resolveLang(u.language);
      console.log(`  ${u.id}  @${u.username || '—'}  ${bal}  [${lang}]`);
      console.log(COPY.gold[lang](bal));
      console.log('');
    }
    console.log('── SILVER users ──');
    for (const u of silver) {
      const bal = `$${u.balanceUsd.toFixed(2)}`;
      const lang = resolveLang(u.language);
      console.log(`  ${u.id}  @${u.username || '—'}  ${bal}  [${lang}]`);
      console.log(COPY.silver[lang](bal));
      console.log('');
    }
    console.log('── PUSH gold ──');
    console.log(JSON.stringify(PUSH.gold, null, 2));
    console.log('── PUSH silver ──');
    console.log(JSON.stringify(PUSH.silver, null, 2));
    process.exit(0);
  }

  // 3. Dedup — which recipients already got a DM for this campaign
  const { rows: alreadyRows } = await query(`
    SELECT recipient_id FROM direct_messages
     WHERE sender_id = $1 AND meta->>'broadcastId' LIKE $2
  `, [SENDER_ID, `${BROADCAST_ID}%`]);
  const alreadySent = new Set(alreadyRows.map((r) => r.recipient_id));

  // 4. Build combined send list, inject force-preview users (always English)
  //    Force-preview users get gold copy regardless of their actual balance.
  const forcedSet = new Set(FORCE_PREVIEW);

  // Strip force-preview from organic lists to avoid double sends
  const organicGold   = gold.filter((u) => !forcedSet.has(u.id) && !alreadySent.has(u.id));
  const organicSilver = silver.filter((u) => !forcedSet.has(u.id) && !alreadySent.has(u.id));

  // Build preview rows (gold copy, language = en, $0.00 shown — preview context clear)
  const previewRows = FORCE_PREVIEW
    .filter((id) => !alreadySent.has(id))
    .map((id) => ({ id, language: 'en', balanceUsd: 0, _tier: 'gold', _isPreview: true }));

  // Annotate organic rows with tier
  const goldRows   = organicGold.map((u) => ({ ...u, _tier: 'gold',   _isPreview: false }));
  const silverRows = organicSilver.map((u) => ({ ...u, _tier: 'silver', _isPreview: false }));

  const allTargets = [...previewRows, ...goldRows, ...silverRows];

  console.log(`Already sent: ${alreadySent.size} · preview: ${previewRows.length} · gold new: ${goldRows.length} · silver new: ${silverRows.length}`);
  if (!allTargets.length) { console.log('Nothing to send.'); process.exit(0); }

  // 5. Write Redis offer keys (idempotent — includes all funded users, even if DM already sent)
  const redis = getRedis();
  const expiresAt = new Date(Date.now() + REDIS_TTL * 1000).toISOString();
  const allFunded = [...gold, ...silver];

  console.log(`\nWriting ${allFunded.length} Redis offer keys...`);
  for (const u of allFunded) {
    const tier       = u.balanceUsd >= 30 ? 'gold' : 'silver';
    const offerPlan  = tier === 'gold' ? 'wallet-prime-activation' : 'wallet-rush-2x';
    const redisKey   = `wallet-offer:${u.id}`;
    const redisValue = JSON.stringify({ tier, balanceUsd: u.balanceUsd, offerPlan, expiresAt });
    try {
      await redis.set(redisKey, redisValue, 'EX', REDIS_TTL);
    } catch (err) {
      console.error(`  Redis write error for ${u.id}: ${err.message}`);
    }
  }
  console.log('Redis keys written.\n');

  // 6. Send DMs
  //    Group targets by [tier × language] for batched INSERTs.
  //    Each batch produces personalized copy based on each user's balance.
  //    Because copy is per-user (balance amount varies), we insert individually
  //    within each batch loop rather than using the multi-row unnest pattern.
  //    However, to match the existing pattern, we use unnest with a uniform
  //    content per batch. Since balances vary per user we process row-by-row
  //    but keep the same dm_threads upsert pattern used in the reference script.

  const meta       = JSON.stringify({ broadcastId: BROADCAST_ID });
  let totalInserted = 0;

  // Process in batches of BATCH_SIZE but one INSERT per user (variable content)
  // We collect inserted rows then do a single dm_threads upsert per batch.
  for (let i = 0; i < allTargets.length; i += BATCH_SIZE) {
    const batch = allTargets.slice(i, i + BATCH_SIZE);
    const insertedBatch = []; // { id: dm_id, recipient_id }

    for (const u of batch) {
      const lang        = resolveLang(u.language);
      const tier        = u._tier;
      const balFmt      = u._isPreview ? '[preview]' : `$${u.balanceUsd.toFixed(2)}`;
      const content     = u._isPreview
        ? COPY.gold.en(balFmt)
        : COPY[tier][lang](balFmt);

      try {
        const { rows: ins } = await query(`
          INSERT INTO direct_messages (sender_id, recipient_id, content, meta)
          VALUES ($1, $2, $3, $4::jsonb)
          RETURNING id, recipient_id
        `, [SENDER_ID, u.id, content, meta]);

        if (ins.length) insertedBatch.push(ins[0]);
      } catch (err) {
        console.error(`  DM insert error for ${u.id}: ${err.message}`);
      }
    }

    if (insertedBatch.length) {
      // Bulk dm_threads upsert for the batch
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
          'You have an offer waiting 🔑',
          insertedBatch.map((r) => r.id),
          insertedBatch.map((r) => r.recipient_id),
        ]);
      } catch (err) {
        console.error(`  dm_threads upsert error: ${err.message}`);
      }

      totalInserted += insertedBatch.length;
    }

    const done = Math.min(i + BATCH_SIZE, allTargets.length);
    console.log(`  DMs: ${done}/${allTargets.length}`);
  }

  console.log(`\n DMs inserted: ${totalInserted}\n`);

  // 7. Send push notifications
  if (SKIP_PUSH) {
    console.log('--skip-push set — skipping push notifications.\n');
  } else {
    PushService.initialize();

    const goldUserIds   = goldRows.map((u) => u.id);
    const silverUserIds = silverRows.map((u) => u.id);

    if (goldUserIds.length) {
      console.log(`Sending gold push to ${goldUserIds.length} users...`);
      try {
        const sent = await PushService.sendToUsers(goldUserIds, PUSH.gold);
        console.log(`  gold push delivered: ${sent}`);
      } catch (err) {
        console.error(`  gold push error: ${err.message}`);
      }
    }

    if (silverUserIds.length) {
      console.log(`Sending silver push to ${silverUserIds.length} users...`);
      try {
        const sent = await PushService.sendToUsers(silverUserIds, PUSH.silver);
        console.log(`  silver push delivered: ${sent}`);
      } catch (err) {
        console.error(`  silver push error: ${err.message}`);
      }
    }
  }

  console.log(`\n═ done — ${BROADCAST_ID} ═\n`);
  process.exit(0);
}

if (require.main === module) {
  main().catch((err) => { console.error('Fatal:', err); process.exit(1); });
}

module.exports = { main };
