#!/usr/bin/env node
'use strict';

/**
 * recovery-failed-payments-oct29-nov5.js
 *
 * Meld switched to async settlement (status="submitted") on ~Oct 29 2026,
 * causing USDC to land in users' Privy embedded wallets instead of Carlos's
 * split address. The reconcile service only watched Carlos's address, so all
 * on-ramp payments from Oct 29 - Nov 5 were marked failed_unconfirmed.
 *
 * This script:
 *   1. Loads all failed_unconfirmed / pending rows in that window
 *   2. For each, looks up the Privy user's embedded wallet via Privy API
 *   3. Queries Alchemy for USDC inflows at that embedded wallet (all history)
 *   4. If an inflow matches the amount ±10% within ±24h of created_at → GRANT
 *   5. Marks the row confirmed + fulfils the membership
 *
 * Dry-run by default. Pass --apply to execute grants.
 *
 * Usage:
 *   node recovery-failed-payments-oct29-nov5.js            # dry run
 *   node recovery-failed-payments-oct29-nov5.js --apply    # live grants
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query } = require(path.join(BACKEND, 'config/postgres'));

const APPLY = process.argv.includes('--apply');
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const SLIPPAGE = 0.10; // 10% — Meld fees vary
const TIME_WINDOW_MS = 24 * 60 * 60 * 1000; // ±24h

// Skip Carlos's own test rows — he already has PRIME.
const SKIP_PNPTV_USER_IDS = new Set(['8599671840']);

// Already PRIME — payments were probably abandoned attempts; no grant needed.
const ALREADY_ACTIVE_IDS = new Set([
  '6733801448',  // UR_FLYBOY86 — already PRIME lifetime
  '6984257203',  // NicoReiss0521 — already PRIME
  'e3e5e0b3-d5df-4640-91ae-0b2305935b3f', // BARIADITO — already PRIME
  '14c5e8c8-0379-4689-b5b1-2a0ceb409f80', // TREYNOR33 — already PRIME
]);

// ── Alchemy ──────────────────────────────────────────────────────────────────

async function fetchAllUsdcInflows(walletAddress) {
  const apiKey = process.env.ALCHEMY_API_KEY;
  if (!apiKey) return [];

  const url = `https://base-mainnet.g.alchemy.com/v2/${apiKey}`;
  const allTransfers = [];
  let pageKey = undefined;

  do {
    const params = {
      toAddress: walletAddress,
      contractAddresses: [USDC_BASE],
      category: ['erc20'],
      withMetadata: true,
      excludeZeroValue: true,
      maxCount: '0x64', // 100 per page
      order: 'desc',
    };
    if (pageKey) params.pageKey = pageKey;

    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'alchemy_getAssetTransfers', params: [params] }),
      signal: AbortSignal.timeout(15_000),
    });
    const j = await r.json();
    const transfers = (j.result?.transfers || []).map(t => ({
      tx_hash: t.hash,
      from: t.from,
      amount: Number(t.value),
      timestamp: Date.parse(t.metadata?.blockTimestamp || 0),
    }));
    allTransfers.push(...transfers);
    pageKey = j.result?.pageKey;
  } while (pageKey);

  return allTransfers;
}

function inflowMatches(inflow, amountUsd, createdAtMs) {
  const lo = amountUsd * (1 - SLIPPAGE);
  const hi = amountUsd * (1 + SLIPPAGE);
  if (inflow.amount < lo || inflow.amount > hi) return false;
  const diff = Math.abs(inflow.timestamp - createdAtMs);
  return diff <= TIME_WINDOW_MS;
}

// ── Privy API ─────────────────────────────────────────────────────────────────

async function getEmbeddedWalletAddress(privyUserId) {
  const appId = process.env.PRIVY_CHECKOUT_APP_ID || process.env.VITE_PRIVY_CHECKOUT_APP_ID;
  const secret = process.env.PRIVY_CHECKOUT_APP_SECRET;
  if (!appId || !secret) return null;

  const creds = Buffer.from(`${appId}:${secret}`).toString('base64');
  const r = await fetch(`https://auth.privy.io/api/v1/users/${encodeURIComponent(privyUserId)}`, {
    headers: {
      Authorization: `Basic ${creds}`,
      'privy-app-id': appId,
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) return null;
  const user = await r.json();
  const accounts = user?.linkedAccounts || user?.linked_accounts || [];
  const embedded = accounts.find(a =>
    a.type === 'wallet' &&
    (a.wallet_client_type === 'privy' || a.walletClientType === 'privy')
  );
  return embedded?.address || null;
}

// ── Fulfillment ───────────────────────────────────────────────────────────────

async function grantPayment(row, inflow, embeddedWalletAddress) {
  const metadataExtra = {
    recovery_script: 'recovery-failed-payments-oct29-nov5',
    inflow_tx: inflow.tx_hash,
    embedded_wallet: embeddedWalletAddress,
    original_status: row.status,
  };

  // Reset to confirmed, using the inflow tx as canonical hash.
  // Also resets status from failed_unconfirmed so the row is discoverable.
  const { rowCount } = await query(
    `UPDATE checkout_payments
        SET tx_hash    = $1,
            status     = 'confirmed',
            amount_usd = $2,
            metadata   = metadata || $4::jsonb
      WHERE id = $3
        AND status IN ('failed_unconfirmed','pending','failed')`,
    [
      inflow.tx_hash,
      inflow.amount,
      row.id,
      JSON.stringify(metadataExtra),
    ]
  );
  if (!rowCount) {
    console.log(`  ⚠️  id=${row.id} UPDATE matched 0 rows — may already be confirmed by another run`);
    return false;
  }

  if (!row.pnptv_user_id) {
    console.log(`  ⚠️  id=${row.id} confirmed but pnptv_user_id=NULL — membership grant skipped, needs manual follow-up`);
    return true;
  }

  const svc = require(path.join(BACKEND, 'services/privyCheckoutService'));
  try {
    const result = await svc.fulfillCheckoutPayment(row.id);
    if (result?.fulfilled) {
      console.log(`  ✅  id=${row.id} fulfilled → ${row.pnptv_user_id} plan=${row.plan_id}`);
    } else {
      console.log(`  ⚠️  id=${row.id} confirmed but fulfil returned: ${JSON.stringify(result)}`);
    }
  } catch (err) {
    console.log(`  ❌  id=${row.id} fulfil threw: ${err.message}`);
  }
  return true;
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log(`\n${'═'.repeat(70)}`);
  console.log(`  Recovery: failed payments Oct 29 – Nov 5 2026`);
  console.log(`  Mode: ${APPLY ? '🔴 APPLY (live grants)' : '🟡 DRY RUN (no changes)'}`);
  console.log(`${'═'.repeat(70)}\n`);

  const { rows } = await query(`
    SELECT id, tx_hash, plan_id, pnptv_user_id, privy_user_id, kind,
           amount_usd, buyer_email, created_at, status, metadata
      FROM checkout_payments
     WHERE created_at >= '2026-10-29'
       AND created_at < '2026-11-06'
       AND status IN ('failed_unconfirmed','pending','failed')
     ORDER BY created_at DESC
  `);

  console.log(`Found ${rows.length} rows to process\n`);

  const results = {
    skipped_carlos_test: [],
    skipped_already_active: [],
    skipped_anomalous: [],
    no_wallet: [],
    no_inflow: [],
    granted: [],
    errors: [],
  };

  for (const row of rows) {
    const label = `id=${row.id} user=${row.pnptv_user_id || 'NULL'} email=${row.buyer_email} $${row.amount_usd} ${row.plan_id} [${row.status}]`;
    console.log(`\n── ${label}`);

    // Skip Carlos's own test rows
    if (SKIP_PNPTV_USER_IDS.has(row.pnptv_user_id) && row.buyer_email === 'carlosjimenezmanrique@gmail.com') {
      console.log(`  ⏭️  SKIP — Carlos test row`);
      results.skipped_carlos_test.push(row.id);
      continue;
    }

    // Skip anomalous rows where andresjuan email landed on Carlos's pnptv ID
    if (SKIP_PNPTV_USER_IDS.has(row.pnptv_user_id) && row.buyer_email !== 'carlosjimenezmanrique@gmail.com') {
      console.log(`  ⚠️  SKIP ANOMALOUS — pnptv_user_id=8599671840 but email=${row.buyer_email}`);
      results.skipped_anomalous.push({ id: row.id, email: row.buyer_email });
      continue;
    }

    // Skip users already active (they may have abandoned or already got access another way)
    if (ALREADY_ACTIVE_IDS.has(row.pnptv_user_id)) {
      console.log(`  ⏭️  SKIP — user already has active PRIME membership`);
      results.skipped_already_active.push(row.id);
      continue;
    }

    // Look up Privy embedded wallet
    let embeddedWallet = null;
    try {
      embeddedWallet = await getEmbeddedWalletAddress(row.privy_user_id);
      console.log(`  👛  embedded wallet: ${embeddedWallet || 'NOT FOUND'}`);
    } catch (err) {
      console.log(`  ❌  Privy lookup failed: ${err.message}`);
      results.errors.push({ id: row.id, reason: `privy_lookup: ${err.message}` });
      continue;
    }

    if (!embeddedWallet) {
      console.log(`  ⏭️  SKIP — no embedded wallet found in Privy for ${row.privy_user_id}`);
      results.no_wallet.push(row.id);
      continue;
    }

    // Fetch USDC inflows at embedded wallet
    let inflows = [];
    try {
      inflows = await fetchAllUsdcInflows(embeddedWallet);
      console.log(`  📊  ${inflows.length} USDC inflows found at wallet`);
    } catch (err) {
      console.log(`  ❌  Alchemy fetch failed: ${err.message}`);
      results.errors.push({ id: row.id, reason: `alchemy: ${err.message}` });
      continue;
    }

    const createdAtMs = new Date(row.created_at).getTime();
    const match = inflows.find(inf => inflowMatches(inf, Number(row.amount_usd), createdAtMs));

    if (!match) {
      console.log(`  ❌  NO MATCHING INFLOW — no USDC found within ±24h matching $${row.amount_usd} ±10%`);
      if (inflows.length > 0) {
        const nearby = inflows
          .filter(i => Math.abs(i.timestamp - createdAtMs) < 48 * 60 * 60 * 1000)
          .slice(0, 3);
        if (nearby.length) {
          console.log(`     Nearby inflows (±48h): ${nearby.map(i => `$${i.amount} at ${new Date(i.timestamp).toISOString()}`).join(', ')}`);
        }
      }
      results.no_inflow.push({ id: row.id, pnptv_user_id: row.pnptv_user_id, email: row.buyer_email, amount: row.amount_usd });
      continue;
    }

    console.log(`  💰  MATCH: $${match.amount} inflow at ${new Date(match.timestamp).toISOString()} tx=${match.tx_hash}`);

    if (!APPLY) {
      console.log(`  🟡  DRY RUN — would grant plan=${row.plan_id} to ${row.pnptv_user_id || `email:${row.buyer_email}`}`);
      results.granted.push({ id: row.id, pnptv_user_id: row.pnptv_user_id, email: row.buyer_email, amount: match.amount, plan_id: row.plan_id });
      continue;
    }

    try {
      await grantPayment(row, match, embeddedWallet);
      results.granted.push({ id: row.id, pnptv_user_id: row.pnptv_user_id, email: row.buyer_email, amount: match.amount, plan_id: row.plan_id });
    } catch (err) {
      console.log(`  ❌  grantPayment threw: ${err.message}`);
      results.errors.push({ id: row.id, reason: err.message });
    }
  }

  // ── Summary ─────────────────────────────────────────────────────────────────
  console.log(`\n${'═'.repeat(70)}`);
  console.log(`  SUMMARY`);
  console.log(`${'═'.repeat(70)}`);
  console.log(`  Carlos test rows skipped:    ${results.skipped_carlos_test.length}`);
  console.log(`  Already-active skipped:      ${results.skipped_already_active.length}`);
  console.log(`  Anomalous rows skipped:      ${results.skipped_anomalous.length}`);
  console.log(`  No embedded wallet found:    ${results.no_wallet.length}`);
  console.log(`  No matching USDC inflow:     ${results.no_inflow.length}`);
  console.log(`  ${APPLY ? '✅ Granted' : '🟡 Would grant'}:               ${results.granted.length}`);
  console.log(`  Errors:                      ${results.errors.length}`);

  if (results.granted.length) {
    console.log(`\n  Grants:`);
    for (const g of results.granted) {
      console.log(`    id=${g.id}  $${g.amount}  ${g.plan_id}  user=${g.pnptv_user_id || `email:${g.email}`}`);
    }
  }

  if (results.no_inflow.length) {
    console.log(`\n  No-inflow (possibly abandoned/cancelled):`);
    for (const n of results.no_inflow) {
      console.log(`    id=${n.id}  $${n.amount}  user=${n.pnptv_user_id || `email:${n.email}`}`);
    }
  }

  if (results.errors.length) {
    console.log(`\n  Errors:`);
    for (const e of results.errors) {
      console.log(`    id=${e.id}  ${e.reason}`);
    }
  }

  if (results.skipped_anomalous.length) {
    console.log(`\n  ⚠️  Anomalous rows (pnptv_user_id=8599671840 on non-Carlos privy sessions) — needs manual review:`);
    for (const a of results.skipped_anomalous) {
      console.log(`    id=${a.id}  email=${a.email}`);
    }
  }

  console.log('');
  process.exit(0);
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
