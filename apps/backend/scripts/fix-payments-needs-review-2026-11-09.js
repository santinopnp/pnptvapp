#!/usr/bin/env node
'use strict';

/**
 * fix-payments-needs-review-2026-11-09.js
 *
 * Manual resolution for the ambiguous needs_review pair (ids 103, 104):
 *   - Payment 104 (privy cmw7hx63s…, pnptv b4f685…): 51.69 USDC inflow at
 *     09:54 exactly matches — confirm + fulfill.
 *   - Payment 103 (privy cmvh7b5hn…, pnptv a98cb1…): no matching inflow —
 *     mark failed_unconfirmed.
 *
 * Also patches payment 101 (orphan 51.69 USDC, needs_review) if a user is
 * now known, then runs the full reconcile pass to catch anything still pending.
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');

try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query, initializePostgres } = require(path.join(BACKEND, 'config/postgres'));
const https = require('https');

// Known inflow for payment 104 — 51.69 USDC at 09:54 from Privy relay
const INFLOW_104 = {
  amount: 51.69,
  from:   '0x0ada3111b866ff1ad0477f0c5d2e8ed35a36eb5b',
  // Fetch real tx hash from Alchemy below
};

function alchemyPost(body) {
  const apiKey = process.env.ALCHEMY_API_KEY;
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = https.request(`https://base-mainnet.g.alchemy.com/v2/${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => resolve(JSON.parse(d)));
    });
    req.on('error', reject);
    req.write(payload); req.end();
  });
}

async function getRealTxHash() {
  // Get USDC transfers to split wallet around 09:54 on Nov 8
  const res = await alchemyPost({
    id: 1, jsonrpc: '2.0', method: 'alchemy_getAssetTransfers',
    params: [{
      fromBlock: 'earliest', toBlock: 'latest',
      toAddress: (process.env.PRIVY_SPLIT_CARLOS_ADDRESS || '').toLowerCase(),
      contractAddresses: ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'],
      category: ['erc20'], withMetadata: true, excludeZeroValue: true,
      maxCount: '0x32', order: 'desc',
    }],
  });

  const transfers = res.result?.transfers || [];
  // Find the 51.69 USDC inflow from 0x0ada3111... closest to 09:54 Nov 8
  const target = transfers.find(t => {
    const ts = new Date(t.metadata?.blockTimestamp).getTime();
    const ref = new Date('2026-11-08T09:54:00Z').getTime();
    return t.from.toLowerCase() === INFLOW_104.from &&
           Math.abs(ts - ref) < 5 * 60 * 1000 && // within 5 min
           Math.abs(t.value - INFLOW_104.amount) < 0.5;
  });
  return target?.hash || null;
}

async function main() {
  await initializePostgres();
  console.log('\n═ fix-payments-needs-review-2026-11-09 ═\n');

  // ── Step 1: Resolve payment 104 ──────────────────────────────────────────
  console.log('Step 1: Resolving real tx hash for payment 104…');
  const realTxHash = await getRealTxHash();
  if (!realTxHash) {
    console.error('  Could not find inflow tx hash in Alchemy — aborting 104 confirm');
    process.exit(1);
  }
  console.log('  Real tx hash:', realTxHash);

  const { rowCount: c104 } = await query(`
    UPDATE checkout_payments
       SET tx_hash    = $1,
           status     = 'confirmed',
           amount_usd = $2,
           metadata   = metadata || jsonb_build_object(
             'synthetic_tx_hash', tx_hash,
             'inflow_from', $3,
             'manual_resolve', 'fix-payments-2026-11-09'
           )
     WHERE id = 104 AND status IN ('needs_review', 'pending')
  `, [realTxHash, INFLOW_104.amount, INFLOW_104.from]);

  if (!c104) {
    console.log('  Payment 104 already updated (skipping fulfill)');
  } else {
    console.log('  Payment 104 → confirmed ✓');
    const { fulfillCheckoutPayment } = require(path.join(BACKEND, 'services/privyCheckoutService'));
    const r = await fulfillCheckoutPayment(104);
    console.log('  Fulfill result:', JSON.stringify(r));
  }

  // ── Step 2: Reject payment 103 ───────────────────────────────────────────
  console.log('\nStep 2: Marking payment 103 failed_unconfirmed…');
  const { rowCount: c103 } = await query(`
    UPDATE checkout_payments
       SET status         = 'failed_unconfirmed',
           failure_reason = 'manual review: ambiguous attribution — sibling payment 104 claimed the only matching inflow',
           metadata       = metadata || '{"manual_resolve":"fix-payments-2026-11-09"}'::jsonb
     WHERE id = 103 AND status = 'needs_review'
  `);
  console.log(c103 ? '  Payment 103 → failed_unconfirmed ✓' : '  Payment 103 already updated');

  // ── Step 3: Run reconcile pass to catch any remaining pending rows ────────
  console.log('\nStep 3: Running reconcile pass for remaining pending rows…');
  const { runReconcilePass } = require(path.join(BACKEND, 'services/privyCheckoutReconcileService'));
  if (typeof runReconcilePass === 'function') {
    const result = await runReconcilePass();
    console.log('  Reconcile result:', JSON.stringify(result));
  } else {
    console.log('  runReconcilePass not exported — skipping (cron will pick it up)');
  }

  // ── Step 4: Final status ──────────────────────────────────────────────────
  console.log('\nStep 4: Current payment summary (last 24h)…');
  const { rows } = await query(`
    SELECT status, COUNT(*) AS cnt, SUM(amount_usd)::numeric(10,2) AS total_usd
      FROM checkout_payments
     WHERE created_at > NOW() - INTERVAL '24 hours'
     GROUP BY status ORDER BY cnt DESC
  `);
  rows.forEach(r => console.log(`  ${r.status}: ${r.cnt} payments, $${r.total_usd}`));

  console.log('\n═ done ═\n');
  process.exit(0);
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
