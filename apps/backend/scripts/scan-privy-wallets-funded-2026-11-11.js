#!/usr/bin/env node
'use strict';

/**
 * Paginate through ALL Privy legacy embedded wallets (via walletApi.getWallets)
 * across the AUTH, CHECKOUT, and TREASURY apps, check USDC balance on Base +
 * Ethereum + Polygon + Arbitrum, and report any wallet holding >= MIN USDC.
 *
 * Also correlates each wallet address with the PNPtv users table so you know
 * exactly which user (if any) owns each funded wallet.
 *
 * Usage:
 *   node scan-privy-wallets-funded-2026-11-11.js [--min=1] [--app=checkout|auth|treasury|all]
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));
const { PrivyClient } = require('@privy-io/server-auth');
const { createPublicClient, http } = require('viem');
const viemChains = require('viem/chains');

// ── CLI args ──────────────────────────────────────────────────────────────────
const MIN = Number(
  (process.argv.find(a => a.startsWith('--min=')) || '--min=1').split('=')[1]
);
const APP_FILTER = (
  (process.argv.find(a => a.startsWith('--app=')) || '--app=all').split('=')[1]
).toLowerCase();

// ── USDC contracts ────────────────────────────────────────────────────────────
const USDC_CHAINS = [
  { name: 'base',     chain: viemChains.base,     rpcHost: 'base-mainnet.g.alchemy.com',    fallback: 'https://mainnet.base.org',      address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' },
  { name: 'ethereum', chain: viemChains.mainnet,  rpcHost: 'eth-mainnet.g.alchemy.com',     fallback: 'https://cloudflare-eth.com',    address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' },
  { name: 'polygon',  chain: viemChains.polygon,  rpcHost: 'polygon-mainnet.g.alchemy.com', fallback: 'https://polygon-rpc.com',       address: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359' },
  { name: 'arbitrum', chain: viemChains.arbitrum, rpcHost: 'arb-mainnet.g.alchemy.com',     fallback: 'https://arb1.arbitrum.io/rpc',  address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831' },
];
const BALANCE_ABI = [{
  name: 'balanceOf', type: 'function', stateMutability: 'view',
  inputs: [{ name: 'account', type: 'address' }],
  outputs: [{ type: 'uint256' }],
}];

async function usdcBalance(address) {
  const key = process.env.ALCHEMY_API_KEY;
  const results = await Promise.allSettled(USDC_CHAINS.map(async (c) => {
    const rpc = key ? `https://${c.rpcHost}/v2/${key}` : c.fallback;
    const client = createPublicClient({ chain: c.chain, transport: http(rpc) });
    const raw = await client.readContract({
      address: c.address, abi: BALANCE_ABI, functionName: 'balanceOf', args: [address],
    });
    return { name: c.name, usd: Number(raw) / 1_000_000 };
  }));
  let total = 0;
  const perChain = {};
  results.forEach((r, i) => {
    const cname = USDC_CHAINS[i].name;
    if (r.status === 'fulfilled') { perChain[cname] = r.value.usd; total += r.value.usd; }
    else { perChain[cname] = null; }
  });
  return { total, perChain };
}

// ── Privy app configs ─────────────────────────────────────────────────────────
function buildApps() {
  const apps = [];

  if (APP_FILTER === 'all' || APP_FILTER === 'checkout') {
    const id     = process.env.PRIVY_CREATOR_APP_ID || process.env.VITE_PRIVY_CHECKOUT_APP_ID;
    const secret = process.env.PRIVY_CHECKOUT_APP_SECRET;
    const authKey = process.env.PRIVY_CHECKOUT_AUTHORIZATION_KEY;
    if (id && secret) {
      apps.push({ label: 'CHECKOUT', client: new PrivyClient(id, secret, authKey ? { walletApi: { authorizationPrivateKey: authKey } } : {}) });
    } else {
      console.warn('[warn] CHECKOUT app creds missing — skipping');
    }
  }

  if (APP_FILTER === 'all' || APP_FILTER === 'auth') {
    const id     = process.env.PRIVY_APP_ID;
    const secret = process.env.PRIVY_APP_SECRET;
    if (id && secret) {
      apps.push({ label: 'AUTH', client: new PrivyClient(id, secret) });
    } else {
      console.warn('[warn] AUTH app creds missing — skipping');
    }
  }

  if (APP_FILTER === 'all' || APP_FILTER === 'treasury') {
    const id     = process.env.PRIVY_TREASURY_APP_ID;
    const secret = process.env.PRIVY_TREASURY_APP_SECRET;
    if (id && secret) {
      apps.push({ label: 'TREASURY', client: new PrivyClient(id, secret) });
    } else {
      console.warn('[warn] TREASURY app creds missing — skipping');
    }
  }

  return apps;
}

// ── Paginate all ethereum wallets from one Privy app ─────────────────────────
async function fetchAllWallets(label, client) {
  const wallets = [];
  let cursor;
  let page = 0;
  do {
    const params = { chainType: 'ethereum', limit: 100 };
    if (cursor) params.cursor = cursor;
    const res = await client.walletApi.getWallets(params);
    const batch = res.data || [];
    wallets.push(...batch);
    cursor = res.nextCursor || null;
    page++;
    if (page % 5 === 0) process.stdout.write(`  [${label}] ${wallets.length} wallets fetched…\r`);
  } while (cursor);
  return wallets;
}

// ── Build address → PNPtv user map ───────────────────────────────────────────
async function buildUserMap() {
  const { rows } = await query(`
    SELECT id, username, first_name, role, creator_status,
           lower(wallet_address) AS addr,
           lower(previous_wallet_address) AS prev_addr
      FROM users
     WHERE wallet_address IS NOT NULL OR previous_wallet_address IS NOT NULL
  `);
  const map = new Map();
  for (const r of rows) {
    if (r.addr)      map.set(r.addr,      { ...r, slot: 'current' });
    if (r.prev_addr) map.set(r.prev_addr, { ...r, slot: 'previous' });
  }
  return map;
}

async function main() {
  console.log(`\nPrivy legacy embedded wallet scanner — ${new Date().toISOString()}`);
  console.log(`Min USDC: $${MIN}  |  App filter: ${APP_FILTER}\n`);

  const apps = buildApps();
  if (!apps.length) { console.error('No Privy app creds available. Abort.'); process.exit(1); }

  const userMap = await buildUserMap();
  console.log(`DB user map built: ${userMap.size} address entries\n`);

  const allWallets = [];   // { label, id, address, createdAt, ownerDbUser? }
  const seen = new Set();  // deduplicate across apps

  for (const { label, client } of apps) {
    process.stdout.write(`Fetching wallets from ${label} app…\n`);
    let batch;
    try {
      batch = await fetchAllWallets(label, client);
    } catch (err) {
      console.warn(`  [${label}] walletApi.getWallets failed: ${err.message}`);
      continue;
    }
    console.log(`  [${label}] ${batch.length} ethereum wallets returned\n`);

    for (const w of batch) {
      const addr = String(w.address || '').toLowerCase();
      if (!addr || seen.has(addr)) continue;
      seen.add(addr);
      allWallets.push({
        label,
        walletId: w.id,
        address: addr,
        createdAt: w.createdAt,
        dbUser: userMap.get(addr) || null,
      });
    }
  }

  console.log(`\nTotal unique ethereum wallets: ${allWallets.length}`);
  console.log(`Checking USDC balances (min $${MIN})…\n`);

  const funded = [];
  let checked = 0;
  for (const w of allWallets) {
    try {
      const { total, perChain } = await usdcBalance(w.address);
      checked++;
      if (total >= MIN) {
        funded.push({ ...w, total, perChain });
      }
      if (checked % 25 === 0) {
        process.stdout.write(`  ${checked}/${allWallets.length} checked, ${funded.length} funded so far\r`);
      }
    } catch (err) {
      console.error(`  ✗ balance check failed for ${w.address}: ${err.message}`);
    }
  }

  funded.sort((a, b) => b.total - a.total);

  console.log(`\n${'═'.repeat(70)}`);
  console.log(`FUNDED WALLETS (>= $${MIN} USDC)  —  ${funded.length} / ${checked} checked`);
  console.log('═'.repeat(70));

  if (!funded.length) {
    console.log('  None found.');
  } else {
    let grandTotal = 0;
    for (const f of funded) {
      grandTotal += f.total;
      const user = f.dbUser;
      const userInfo = user
        ? `DB: @${user.username || '—'} (${user.id.slice(0,10)}) ${user.creator_status ? `[creator:${user.creator_status}]` : ''} [${user.slot}]`
        : 'DB: NOT LINKED';

      console.log(`\n  ${f.address}`);
      console.log(`    App: ${f.label}  |  Wallet ID: ${f.walletId}`);
      console.log(`    Created: ${f.createdAt ? new Date(f.createdAt).toISOString().slice(0,10) : '—'}`);
      console.log(`    Balance: $${f.total.toFixed(4)} USDC total`);
      const chains = Object.entries(f.perChain)
        .filter(([, v]) => v && v > 0)
        .map(([k, v]) => `${k}=$${v.toFixed(4)}`)
        .join('  ');
      if (chains) console.log(`    Chains: ${chains}`);
      console.log(`    ${userInfo}`);
    }

    console.log(`\n${'─'.repeat(70)}`);
    console.log(`Grand total USDC held: $${grandTotal.toFixed(2)}`);

    // Bucket summary
    const buckets = { '≥$100': 0, '$50-100': 0, '$20-50': 0, '$10-20': 0, '$5-10': 0, '$1-5': 0 };
    for (const f of funded) {
      if      (f.total >= 100) buckets['≥$100']++;
      else if (f.total >= 50)  buckets['$50-100']++;
      else if (f.total >= 20)  buckets['$20-50']++;
      else if (f.total >= 10)  buckets['$10-20']++;
      else if (f.total >= 5)   buckets['$5-10']++;
      else                     buckets['$1-5']++;
    }
    console.log('\nBy bucket:');
    for (const [k, v] of Object.entries(buckets)) if (v) console.log(`  ${k}: ${v}`);

    const unlinked = funded.filter(f => !f.dbUser).length;
    if (unlinked) console.log(`\n⚠️  ${unlinked} funded wallet(s) have NO PNPtv DB user — may need manual reconciliation`);
  }

  console.log('');
  process.exit(0);
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
