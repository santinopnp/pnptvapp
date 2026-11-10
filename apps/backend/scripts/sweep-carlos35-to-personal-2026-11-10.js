#!/usr/bin/env node
'use strict';

/**
 * sweep-carlos35-to-personal-2026-11-10.js
 *
 * Sweeps the full USDC balance from the carlos-35 Privy split wallet
 * to Santino's personal wallet (CRYPTO_RECEIVING_ADDRESS).
 *
 * Uses the PRIVY_TREASURY_APP_ID/SECRET + PRIVY_SPLIT_CARLOS_WALLET_ID
 * to sign the on-chain USDC transfer via Privy's server wallet API.
 *
 * Usage:
 *   node sweep-carlos35-to-personal-2026-11-10.js           # live
 *   node sweep-carlos35-to-personal-2026-11-10.js --dry-run # balance check only
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');

try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const DRY_RUN = process.argv.includes('--dry-run');

const USDC_ADDRESS_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const USDC_DECIMALS     = 6;
const CHAIN_ID          = 8453; // Base mainnet

const USDC_BALANCE_ABI = [{
  inputs: [{ internalType: 'address', name: 'account', type: 'address' }],
  name: 'balanceOf',
  outputs: [{ internalType: 'uint256', name: '', type: 'uint256' }],
  stateMutability: 'view',
  type: 'function',
}];

const USDC_TRANSFER_ABI = [{
  inputs: [
    { internalType: 'address', name: 'to',    type: 'address' },
    { internalType: 'uint256', name: 'value', type: 'uint256' },
  ],
  name: 'transfer',
  outputs: [{ internalType: 'bool', name: '', type: 'bool' }],
  stateMutability: 'nonpayable',
  type: 'function',
}];

async function main() {
  const appId          = process.env.PRIVY_TREASURY_APP_ID;
  const appSecret      = process.env.PRIVY_TREASURY_APP_SECRET;
  const carlosWalletId = process.env.PRIVY_SPLIT_CARLOS_WALLET_ID;
  const carlosAddr     = (process.env.PRIVY_SPLIT_CARLOS_ADDRESS || '').toLowerCase();
  const personalAddr   = (process.env.CRYPTO_RECEIVING_ADDRESS   || '').toLowerCase();

  if (!appId || !appSecret)      { console.error('PRIVY_TREASURY_APP_ID/SECRET missing'); process.exit(1); }
  if (!carlosWalletId)           { console.error('PRIVY_SPLIT_CARLOS_WALLET_ID missing'); process.exit(1); }
  if (!carlosAddr)               { console.error('PRIVY_SPLIT_CARLOS_ADDRESS missing');   process.exit(1); }
  if (!personalAddr)             { console.error('CRYPTO_RECEIVING_ADDRESS missing');     process.exit(1); }

  console.log('\n═ sweep carlos-35 → personal ═');
  console.log(` From wallet ID : ${carlosWalletId}`);
  console.log(` From address   : ${carlosAddr}`);
  console.log(` To (personal)  : ${personalAddr}`);
  if (DRY_RUN) console.log(' MODE: DRY RUN\n');

  // ── 1. Read current USDC balance on Base ─────────────────────────────────
  const { createPublicClient, http, encodeFunctionData, parseUnits } = require('viem');
  const { base } = require('viem/chains');

  const alchemyKey = process.env.ALCHEMY_API_KEY;
  const rpcUrl     = alchemyKey
    ? `https://base-mainnet.g.alchemy.com/v2/${alchemyKey}`
    : 'https://mainnet.base.org';

  const publicClient = createPublicClient({ chain: base, transport: http(rpcUrl) });

  const rawBalance = await publicClient.readContract({
    address: USDC_ADDRESS_BASE,
    abi:     USDC_BALANCE_ABI,
    functionName: 'balanceOf',
    args:    [carlosAddr],
  });
  const balanceUsd = Number(rawBalance) / Math.pow(10, USDC_DECIMALS);

  console.log(`\n Balance: $${balanceUsd.toFixed(6)} USDC on Base`);

  if (balanceUsd < 0.01) {
    console.log(' Nothing to sweep (< $0.01). Exiting.');
    process.exit(0);
  }

  if (DRY_RUN) {
    console.log(` Would sweep $${balanceUsd.toFixed(6)} → ${personalAddr}`);
    console.log('\n(dry run — no transaction sent)\n');
    process.exit(0);
  }

  // ── 2. Build & send transfer via Privy treasury wallet ───────────────────
  const { PrivyClient } = require('@privy-io/server-auth');
  const privy = new PrivyClient(appId, appSecret);

  const amountWei = parseUnits(balanceUsd.toFixed(USDC_DECIMALS), USDC_DECIMALS);
  const data      = encodeFunctionData({
    abi:          USDC_TRANSFER_ABI,
    functionName: 'transfer',
    args:         [personalAddr, amountWei],
  });

  console.log(` Sending $${balanceUsd.toFixed(6)} USDC to ${personalAddr} ...`);

  const resp = await privy.walletApi.ethereum.sendTransaction({
    walletId: carlosWalletId,
    caip2:    `eip155:${CHAIN_ID}`,
    transaction: {
      to:      USDC_ADDRESS_BASE,
      data,
      value:   '0x0',
      chainId: CHAIN_ID,
    },
  });

  const txHash = resp?.hash || resp?.data?.hash || JSON.stringify(resp);
  console.log(`\n tx hash: ${txHash}`);
  console.log(`\n═ done — $${balanceUsd.toFixed(6)} swept ═\n`);
  process.exit(0);
}

main().catch(err => { console.error('Fatal:', err.message || err); process.exit(1); });
