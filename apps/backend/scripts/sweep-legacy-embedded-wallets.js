#!/usr/bin/env node
'use strict';
/**
 * sweep-legacy-embedded-wallets.js
 *
 * Server-side sweep of all funded legacy Privy AUTH-app embedded wallets.
 * Uses Privy server auth to sign USDC (and ETH) transfers out to
 * CRYPTO_RECEIVING_ADDRESS without requiring user action.
 *
 * Prerequisites:
 *   - PRIVY_APP_SECRET must be current (refresh from dashboard.privy.io)
 *   - Run in isolated docker container (not docker exec)
 *
 * Usage:
 *   node sweep-legacy-embedded-wallets.js           # dry-run (default)
 *   node sweep-legacy-embedded-wallets.js --execute # live sweep
 *   node sweep-legacy-embedded-wallets.js --min=10  # skip wallets below $10
 */

const path = require('path');
const https = require('https');
const BACKEND = path.resolve(__dirname, '..');
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { PrivyClient } = require('@privy-io/server-auth');
const { encodeFunctionData, formatUnits, parseUnits } = require('viem');
const { query } = require(path.join(BACKEND, 'config/postgres'));

const EXECUTE = process.argv.includes('--execute');
const MIN_USD = Number((process.argv.find(a => a.startsWith('--min=')) || '--min=1').split('=')[1]);

const USDC_BASE    = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const CAIP2        = 'eip155:8453';
const TO           = process.env.CRYPTO_RECEIVING_ADDRESS;
const BASE_RPC     = process.env.BASE_RPC_URL || 'https://mainnet.base.org';

const USDC_ABI = [{
  name: 'transfer', type: 'function', stateMutability: 'nonpayable',
  inputs: [{ name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }],
  outputs: [{ type: 'bool' }],
}];

// Gas reserve for ETH sweeps — keep 0.00005 ETH (~$0.11) to cover the tx
const ETH_GAS_RESERVE = BigInt('50000000000000'); // 0.00005 ETH in wei

function rpc(body) {
  return new Promise((res, rej) => {
    const d = JSON.stringify(body);
    const req = https.request(BASE_RPC, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d) },
    }, (r) => { let b = ''; r.on('data', c => b += c); r.on('end', () => res(JSON.parse(b))); });
    req.on('error', rej); req.write(d); req.end();
  });
}

async function getLiveBalances(addr) {
  const [usdc, eth] = await Promise.all([
    rpc({ jsonrpc: '2.0', id: 1, method: 'eth_call',
      params: [{ to: USDC_BASE, data: '0x70a08231' + addr.replace(/^0x/, '').toLowerCase().padStart(64, '0') }, 'latest'] }),
    rpc({ jsonrpc: '2.0', id: 2, method: 'eth_getBalance', params: [addr, 'latest'] }),
  ]);
  return {
    usdcRaw: BigInt(usdc.result),
    ethRaw:  BigInt(eth.result),
    usdcNum: Number(BigInt(usdc.result)) / 1e6,
    ethNum:  Number(BigInt(eth.result)) / 1e18,
  };
}

async function getPrivyWalletId(privy, userId, walletAddress) {
  // For privy UUID users: look up by user ID
  if (!/^\d+$/.test(userId)) {
    try {
      const user = await privy.getUser(userId);
      const ew = (user.linkedAccounts || []).find(a =>
        a.type === 'wallet' && a.walletClientType === 'privy' &&
        a.address?.toLowerCase() === walletAddress.toLowerCase()
      );
      if (ew?.id) return ew.id;
      // Also check without strict address match (user might have changed wallet)
      const anyEw = (user.linkedAccounts || []).find(a =>
        a.type === 'wallet' && a.walletClientType === 'privy'
      );
      if (anyEw?.id) return anyEw.id;
    } catch (e) {
      console.error(`  getUser(${userId}) failed: ${e.message}`);
    }
  }

  // For telegram users or fallback: search by wallet address via Privy API
  // GET /api/v1/wallets?address={addr} — returns wallet with its ownerUserId
  try {
    const APP_ID = process.env.PRIVY_APP_ID;
    const APP_SECRET = process.env.PRIVY_APP_SECRET;
    const auth = Buffer.from(`${APP_ID}:${APP_SECRET}`).toString('base64');
    const result = await new Promise((res, rej) => {
      const req = https.request({
        hostname: 'auth.privy.io',
        path: `/api/v1/users?wallet_address=${walletAddress.toLowerCase()}`,
        headers: { 'Authorization': `Basic ${auth}`, 'privy-app-id': APP_ID },
      }, (r) => { let b = ''; r.on('data', c => b += c); r.on('end', () => res(JSON.parse(b))); });
      req.on('error', rej); req.end();
    });
    const user = result.data?.[0] || result;
    const ew = (user?.linkedAccounts || []).find(a =>
      a.type === 'wallet' && a.walletClientType === 'privy'
    );
    if (ew?.id) return ew.id;
  } catch (e) {
    console.error(`  wallet search failed: ${e.message}`);
  }

  return null;
}

async function sweepUsdc(privy, walletId, fromAddr, amountRaw) {
  const calldata = encodeFunctionData({
    abi: USDC_ABI, functionName: 'transfer', args: [TO, amountRaw],
  });
  return privy.walletApi.ethereum.sendTransaction({
    walletId, caip2: CAIP2,
    transaction: { from: fromAddr, to: USDC_BASE, data: calldata },
  });
}

async function sweepEth(privy, walletId, fromAddr, ethRaw) {
  const sendAmount = ethRaw - ETH_GAS_RESERVE;
  if (sendAmount <= 0n) throw new Error(`ETH balance too low after gas reserve`);
  return privy.walletApi.ethereum.sendTransaction({
    walletId, caip2: CAIP2,
    transaction: { from: fromAddr, to: TO, value: `0x${sendAmount.toString(16)}` },
  });
}

async function main() {
  console.log(`\n${'═'.repeat(60)}`);
  console.log(`sweep-legacy-embedded-wallets`);
  console.log(`Mode: ${EXECUTE ? '🔴 EXECUTE' : '🟡 DRY-RUN'}`);
  console.log(`Min threshold: $${MIN_USD}`);
  console.log(`Destination:   ${TO}`);
  console.log(`${'═'.repeat(60)}\n`);

  if (!TO) throw new Error('CRYPTO_RECEIVING_ADDRESS not set');

  const APP_ID = process.env.PRIVY_APP_ID;
  const APP_SECRET = process.env.PRIVY_APP_SECRET;
  if (!APP_ID || !APP_SECRET) throw new Error('PRIVY_APP_ID or PRIVY_APP_SECRET not set');

  const privy = new PrivyClient(APP_ID, APP_SECRET);

  // Load wallet list from DB (use latest snapshot run as seed, verify live)
  const { rows: wallets } = await query(`
    SELECT DISTINCT ON (wallet_address)
      wbs.wallet_address, wbs.user_id, wbs.usdc_balance, wbs.eth_balance,
      wbs.total_usd_value, u.username
    FROM wallet_balance_snapshot wbs
    LEFT JOIN users u ON u.id = wbs.user_id
    WHERE wbs.run_id = (SELECT run_id FROM wallet_balance_snapshot ORDER BY checked_at DESC LIMIT 1)
      AND (wbs.usdc_balance > 0.5 OR wbs.eth_balance > 0.001)
    ORDER BY wallet_address, wbs.total_usd_value DESC
  `);

  console.log(`Loaded ${wallets.length} candidate wallets from snapshot\n`);

  const results = { swept: [], skipped: [], errors: [] };
  let totalUsdcSwept = 0;
  let totalEthSwept = 0;

  for (const w of wallets) {
    const { wallet_address: addr, user_id: userId, username } = w;
    process.stdout.write(`\n${username || userId} | ${addr.slice(0, 10)}... `);

    // 1. Get live on-chain balance
    let live;
    try {
      live = await getLiveBalances(addr);
    } catch (e) {
      console.log(`✗ RPC error: ${e.message}`);
      results.errors.push({ addr, reason: 'rpc: ' + e.message });
      continue;
    }

    const usdEst = live.usdcNum + (live.ethNum * 2250); // rough ETH price
    if (live.usdcRaw === 0n && live.ethRaw < ETH_GAS_RESERVE * 2n) {
      console.log(`skip — zero balance (was $${Number(w.total_usd_value).toFixed(2)} in snapshot)`);
      results.skipped.push({ addr, reason: 'zero_live_balance' });
      continue;
    }
    if (usdEst < MIN_USD) {
      console.log(`skip — $${usdEst.toFixed(2)} < threshold`);
      results.skipped.push({ addr, reason: 'below_threshold' });
      continue;
    }

    console.log(`USDC=${live.usdcNum.toFixed(4)}  ETH=${live.ethNum.toFixed(6)}  (~$${usdEst.toFixed(2)})`);

    // 2. Get Privy wallet_id
    if (!EXECUTE) {
      console.log(`  [DRY] would lookup wallet_id and sweep`);
      results.swept.push({ addr, userId, usdcNum: live.usdcNum, ethNum: live.ethNum, dry: true });
      continue;
    }

    let walletId;
    try {
      walletId = await getPrivyWalletId(privy, userId, addr);
    } catch (e) {
      console.log(`  ✗ wallet_id lookup failed: ${e.message}`);
      results.errors.push({ addr, reason: 'wallet_id: ' + e.message });
      continue;
    }
    if (!walletId) {
      console.log(`  ✗ wallet_id not found`);
      results.errors.push({ addr, reason: 'wallet_id_not_found' });
      continue;
    }
    console.log(`  wallet_id: ${walletId}`);

    // 3. Sweep USDC
    if (live.usdcRaw > 0n) {
      try {
        const tx = await sweepUsdc(privy, walletId, addr, live.usdcRaw);
        console.log(`  ✓ USDC tx: ${tx.hash}`);
        console.log(`    https://basescan.org/tx/${tx.hash}`);
        totalUsdcSwept += live.usdcNum;
        results.swept.push({ addr, userId, type: 'usdc', amount: live.usdcNum, hash: tx.hash });
      } catch (e) {
        console.log(`  ✗ USDC sweep failed: ${e.message}`);
        results.errors.push({ addr, reason: 'usdc_sweep: ' + e.message });
      }
    }

    // 4. Sweep ETH (only if significant — >0.001 ETH)
    if (live.ethRaw > ETH_GAS_RESERVE * 2n) {
      try {
        const tx = await sweepEth(privy, walletId, addr, live.ethRaw);
        const sent = Number(live.ethRaw - ETH_GAS_RESERVE) / 1e18;
        console.log(`  ✓ ETH tx:  ${tx.hash}  (${sent.toFixed(6)} ETH sent)`);
        console.log(`    https://basescan.org/tx/${tx.hash}`);
        totalEthSwept += sent;
        results.swept.push({ addr, userId, type: 'eth', amount: sent, hash: tx.hash });
      } catch (e) {
        console.log(`  ✗ ETH sweep failed: ${e.message}`);
        results.errors.push({ addr, reason: 'eth_sweep: ' + e.message });
      }
    }

    // Rate-limit — Privy API is rate-limited
    await new Promise(r => setTimeout(r, 300));
  }

  console.log(`\n${'═'.repeat(60)}`);
  console.log(`SWEEP COMPLETE`);
  console.log(`  Swept:   ${results.swept.length} wallets`);
  console.log(`  Skipped: ${results.skipped.length}`);
  console.log(`  Errors:  ${results.errors.length}`);
  if (EXECUTE) {
    console.log(`  USDC collected: $${totalUsdcSwept.toFixed(4)}`);
    console.log(`  ETH collected:  ${totalEthSwept.toFixed(6)}`);
  }
  if (results.errors.length) {
    console.log('\nErrors:');
    results.errors.forEach(e => console.log(`  ${e.addr} — ${e.reason}`));
  }
  console.log(`${'═'.repeat(60)}\n`);
  process.exit(results.errors.length ? 1 : 0);
}

main().catch(e => { console.error('Fatal:', e.message); process.exit(1); });
