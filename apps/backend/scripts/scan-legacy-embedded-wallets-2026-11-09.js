#!/usr/bin/env node
'use strict';

/**
 * Scans previous_wallet_address for active users where:
 *  - wallet_lock_reason IS NULL or != 'swept_zero_balance'  (never checked)
 *  - OR wallet_lock_reason = 'multi_wallet_funded_exception' (had funds at rotation, re-verify)
 *
 * Reports any wallets still holding USDC across Base, Ethereum, Polygon, Arbitrum.
 * DRY RUN only — no writes, no DMs.
 *
 * Usage: node scan-legacy-embedded-wallets-2026-11-09.js [--min=0.01]
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));
const { createPublicClient, http } = require('viem');
const viemChains = require('viem/chains');

const MIN = Number((process.argv.find(a => a.startsWith('--min=')) || '--min=0.01').split('=')[1]);

const USDC_BALANCE_ABI = [{
  inputs: [{ internalType: 'address', name: 'account', type: 'address' }],
  name: 'balanceOf',
  outputs: [{ internalType: 'uint256', name: '', type: 'uint256' }],
  stateMutability: 'view',
  type: 'function',
}];

const USDC_CHAINS = [
  { name: 'base',     chain: viemChains.base,     rpcHost: 'base-mainnet.g.alchemy.com',     fallback: 'https://mainnet.base.org',      address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
  { name: 'ethereum', chain: viemChains.mainnet,   rpcHost: 'eth-mainnet.g.alchemy.com',      fallback: 'https://cloudflare-eth.com',    address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' },
  { name: 'polygon',  chain: viemChains.polygon,  rpcHost: 'polygon-mainnet.g.alchemy.com',  fallback: 'https://polygon-rpc.com',       address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359' },
  { name: 'arbitrum', chain: viemChains.arbitrum, rpcHost: 'arb-mainnet.g.alchemy.com',      fallback: 'https://arb1.arbitrum.io/rpc',  address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' },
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
  const perChain = {};
  let total = 0;
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') { perChain[r.value.name] = r.value.usd; total += r.value.usd; }
    else { perChain[USDC_CHAINS[i].name] = null; }
  });
  return { total, perChain };
}

async function main() {
  const { rows } = await query(`
    SELECT
      id, username,
      previous_wallet_address AS wallet,
      wallet_address          AS curr_wallet,
      wallet_lock_reason,
      COALESCE(language,'en') AS language,
      last_active::date       AS last_active
    FROM users
    WHERE previous_wallet_address IS NOT NULL
      AND previous_wallet_address != ''
      AND (
        wallet_lock_reason IS NULL
        OR wallet_lock_reason = 'multi_wallet_funded_exception'
      )
      AND (
        wallet_address IS NULL
        OR wallet_address = ''
        OR lower(wallet_address) != lower(previous_wallet_address)
      )
      AND is_active = true
      AND role != 'banned'
    ORDER BY last_active DESC NULLS LAST
  `);

  console.log(`\nScanning ${rows.length} legacy/previous wallets (threshold: $${MIN} USDC)...`);
  console.log('These were never marked swept_zero_balance — may still hold funds.\n');

  const funded = [];
  let scanned = 0;
  for (const u of rows) {
    try {
      const { total, perChain } = await usdcBalance(u.wallet);
      scanned++;
      if (total >= MIN) {
        funded.push({ ...u, total, perChain });
        const chains = Object.entries(perChain)
          .filter(([, v]) => v > 0)
          .map(([k, v]) => `${k}=$${v.toFixed(2)}`)
          .join(' ');
        console.log(`  FUNDED  @${u.username.padEnd(22)} ${u.wallet}  $${total.toFixed(4)}  [${chains}]  lock=${u.wallet_lock_reason || 'none'}`);
      }
      if (scanned % 10 === 0) process.stdout.write(`  ...${scanned}/${rows.length} scanned\n`);
    } catch (err) {
      console.error(`  ERROR  ${u.id}  ${u.wallet}: ${err.message}`);
    }
  }

  console.log(`\n${'═'.repeat(60)}`);
  console.log(`Total scanned: ${scanned} / ${rows.length}`);
  console.log(`Funded (>= $${MIN}): ${funded.length}`);

  if (funded.length === 0) {
    console.log('\nNo legacy wallets hold USDC above threshold.');
    process.exit(0);
  }

  const totalUsd = funded.reduce((s, f) => s + f.total, 0);
  console.log(`\nTotal USDC in legacy wallets: $${totalUsd.toFixed(2)}`);

  funded.sort((a, b) => b.total - a.total);
  console.log('\nFunded wallets sorted by balance:');
  for (const f of funded) {
    const chains = Object.entries(f.perChain)
      .filter(([, v]) => v && v > 0)
      .map(([k, v]) => `${k}=$${v.toFixed(2)}`)
      .join(' ');
    console.log(`  @${f.username.padEnd(22)} ${f.wallet}  TOTAL=$${f.total.toFixed(2)}  [${chains}]  last_active=${f.last_active}`);
    if (f.curr_wallet) console.log(`    → current wallet: ${f.curr_wallet}  (lock: ${f.wallet_lock_reason})`);
  }

  console.log('\nAction needed: notify each user their old wallet has funds and prompt them to log in and move to their new Privy wallet.');
  process.exit(0);
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
