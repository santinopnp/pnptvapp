#!/usr/bin/env node
/**
 * Dry-run first. Audit the 9 legacy_unverified checkout_payments that have
 * active entitlements granted from them. For each, hit Alchemy to check if
 * the recorded tx_hash is a real USDC transfer to the Carlos split wallet.
 *
 * Prints verdict per row. No DB writes in dry-run mode (default).
 * Pass --execute to actually promote → confirmed or revoke → failed_unconfirmed.
 */
const { query, getPool } = require('../config/postgres');

const EXECUTE = process.argv.includes('--execute');
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const USDC_DECIMALS = 6;
const SLIPPAGE = 0.05; // 5%
const RECEIVER = (process.env.PRIVY_SPLIT_CARLOS_ADDRESS || '').toLowerCase();

const TARGET_PAYMENT_IDS = [30, 35, 37];

// USDC Transfer event: Transfer(address indexed from, address indexed to, uint256 value)
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

async function rpc(method, params) {
  const apiKey = process.env.ALCHEMY_API_KEY;
  if (!apiKey) throw new Error('ALCHEMY_API_KEY not set');
  const r = await fetch(`https://base-mainnet.g.alchemy.com/v2/${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(20_000),
  });
  const j = await r.json();
  if (j.error) throw new Error(`RPC ${method}: ${j.error.message}`);
  return j.result;
}

function pad32(addr) {
  return '0x' + '0'.repeat(24) + addr.replace(/^0x/, '').toLowerCase();
}

async function checkInflow(payment) {
  const txHash = payment.tx_hash;
  if (!txHash || !/^0x[0-9a-f]{64}$/i.test(txHash)) {
    return { verdict: 'invalid_hash', reason: 'tx_hash is not a 32-byte hex (manual record)' };
  }
  const receipt = await rpc('eth_getTransactionReceipt', [txHash]);
  if (!receipt) return { verdict: 'no_tx', reason: 'tx_hash not found on Base — never submitted' };
  if (receipt.status !== '0x1') return { verdict: 'reverted', reason: 'tx was reverted on-chain' };

  const receiverPadded = pad32(RECEIVER);
  const usdcLower = USDC_BASE.toLowerCase();
  const transferLog = (receipt.logs || []).find(l =>
    (l.address || '').toLowerCase() === usdcLower &&
    (l.topics || [])[0] === TRANSFER_TOPIC &&
    ((l.topics || [])[2] || '').toLowerCase() === receiverPadded
  );
  if (!transferLog) {
    return { verdict: 'wrong_recipient', reason: `tx exists but no USDC Transfer log to ${RECEIVER}` };
  }

  const onchain = parseInt(transferLog.data, 16) / (10 ** USDC_DECIMALS);
  const expected = Number(payment.amount_usd);
  const delta = Math.abs(onchain - expected) / expected;
  if (delta > SLIPPAGE) {
    return {
      verdict: 'amount_mismatch',
      reason: `expected $${expected.toFixed(2)}, received $${onchain.toFixed(2)} (${(delta*100).toFixed(1)}% off)`,
      amount_onchain: onchain,
    };
  }
  return { verdict: 'verified_paid', amount_onchain: onchain };
}

async function loadPayments() {
  const { rows } = await query(
    `SELECT cp.id, cp.tx_hash, cp.pnptv_user_id, cp.buyer_email, cp.plan_id,
            cp.amount_usd, cp.created_at, cp.status
       FROM checkout_payments cp
      WHERE cp.id = ANY($1::int[])`,
    [TARGET_PAYMENT_IDS]
  );
  return rows;
}

async function listEntitlementsForPayment(payment) {
  const { rows } = await query(
    `SELECT id, add_on_id, is_lifetime, expires_at, grant_source
       FROM user_entitlements
      WHERE user_id = $1
        AND source_plan_id = $2
        AND granted_at BETWEEN $3::timestamptz - INTERVAL '5 min'
                           AND $3::timestamptz + INTERVAL '48 hours'
        AND grant_source = 'wallet_checkout:privy_checkout'`,
    [payment.pnptv_user_id, payment.plan_id, payment.created_at]
  );
  return rows;
}

async function promoteConfirmed(payment, onchain) {
  await query(
    // These rows already granted entitlements when they were created; mark
    // them fulfilled so the reconciler's retry pass (migration 443) does not
    // deliver them a second time.
    `UPDATE checkout_payments
        SET status = 'confirmed',
            fulfilled_at = COALESCE(fulfilled_at, NOW())
      WHERE id = $1 AND status = 'legacy_unverified'`,
    [payment.id]
  );
  console.log(`  → PROMOTED pay ${payment.id} to confirmed (on-chain $${onchain})`);
}

async function revokeAndFail(payment, entitlements) {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL "pnptv.superadmin_bypass" = 'true'`);
    for (const ent of entitlements) {
      // Soft-revoke: expire now, mark consumed, keep audit trail.
      await client.query(
        `UPDATE user_entitlements
            SET is_consumed = true,
                is_lifetime = false,
                expires_at = LEAST(COALESCE(expires_at, NOW()), NOW()),
                updated_at = NOW()
          WHERE id = $1`,
        [ent.id]
      );
      console.log(`    - revoked entitlement id ${ent.id} (${ent.add_on_id})`);
    }
    await client.query(
      `UPDATE checkout_payments SET status = 'failed_unconfirmed'
         WHERE id = $1 AND status = 'legacy_unverified'`,
      [payment.id]
    );
    await client.query('COMMIT');
    console.log(`  → MARKED pay ${payment.id} failed_unconfirmed + revoked ${entitlements.length} entitlement(s)`);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function main() {
  if (!RECEIVER) {
    console.error('FATAL: PRIVY_SPLIT_CARLOS_ADDRESS not set');
    process.exit(1);
  }
  console.log(`Mode: ${EXECUTE ? 'EXECUTE' : 'DRY-RUN'}`);
  console.log(`Receiver (Carlos split): ${RECEIVER}`);
  console.log();

  const payments = await loadPayments();
  const summary = { verified: [], unpaid: [], errors: [] };

  for (const p of payments) {
    console.log(`--- pay ${p.id} | ${p.buyer_email || '(no email)'} | ${p.plan_id} | $${p.amount_usd} | user=${p.pnptv_user_id || '(unlinked)'}`);
    console.log(`    tx_hash: ${p.tx_hash}`);

    let result;
    try {
      result = await checkInflow(p);
    } catch (err) {
      console.log(`    [ERROR] ${err.message}`);
      summary.errors.push({ pay_id: p.id, error: err.message });
      continue;
    }
    console.log(`    verdict: ${result.verdict}${result.reason ? ' — ' + result.reason : ''}`);

    const ents = await listEntitlementsForPayment(p);
    console.log(`    active entitlements from this pay: ${ents.length}`);

    if (result.verdict === 'verified_paid') {
      summary.verified.push(p.id);
      if (EXECUTE) await promoteConfirmed(p, result.amount_onchain);
      else console.log(`    [DRY] would promote to confirmed`);
    } else {
      summary.unpaid.push({ pay_id: p.id, verdict: result.verdict, entitlements: ents.length, amount_usd: Number(p.amount_usd) });
      if (EXECUTE) {
        if (ents.length === 0) {
          console.log(`    [SKIP revoke] no linkable entitlements — just marking failed_unconfirmed`);
          await query(`UPDATE checkout_payments SET status='failed_unconfirmed' WHERE id=$1 AND status='legacy_unverified'`, [p.id]);
        } else {
          await revokeAndFail(p, ents);
        }
      } else {
        console.log(`    [DRY] would revoke ${ents.length} entitlement(s) + mark failed_unconfirmed`);
      }
    }
    console.log();
    // small delay to be nice to Alchemy
    await new Promise(r => setTimeout(r, 400));
  }

  console.log('\n=== SUMMARY ===');
  console.log(JSON.stringify(summary, null, 2));
  if (!EXECUTE) {
    console.log('\nDRY-RUN complete. Re-run with --execute to apply.');
  }
  process.exit(summary.errors.length ? 1 : 0);
}

main().catch(err => { console.error('FATAL', err); process.exit(1); });
