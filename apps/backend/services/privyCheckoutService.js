'use strict';

/**
 * privyCheckoutService.js
 *
 * Backend service for the /checkout page experiment — a separate Privy app
 * (app ID: VITE_PRIVY_CHECKOUT_APP_ID) with its own embedded wallets, policy
 * enforcement, and 35/35/20/10 split-wallet setup.
 *
 * Responsibilities:
 *   1. getCheckoutClient() — lazy PrivyClient for the CHECKOUT app (not the
 *      main PRIVY_APP_ID). Used to verify JWTs issued by the checkout app.
 *
 *   2. verifyCheckoutPayment(txHash, planId, privyUserId, pnptvUserId) — verify
 *      a USDC-on-Base transfer on-chain, confirm it sent to one of the four
 *      split wallets, confirm the amount matches the plan price, record the
 *      payment, and grant entitlements.
 *
 *      The on-chain split-wallet policy is enforced by the Privy spending
 *      policy (PRIVY_CHECKOUT_POLICY_ID). This function is the server-side
 *      double-check: it independently verifies the tx went to a whitelisted
 *      address and the correct amount landed.
 *
 * Split wallets (env vars, all required at runtime):
 *   PRIVY_SPLIT_CARLOS_ADDRESS    — 35%
 *   PRIVY_SPLIT_MOISES_ADDRESS    — 35%
 *   PRIVY_SPLIT_TREASURY_ADDRESS  — 20%
 *   PRIVY_SPLIT_REINVERSION_ADDRESS — 10%
 *
 * Env (required):
 *   PRIVY_CHECKOUT_APP_ID
 *   PRIVY_CHECKOUT_APP_SECRET
 *   PRIVY_CHECKOUT_AUTHORIZATION_KEY      — P-256 wallet-auth key
 *   PRIVY_CHECKOUT_AUTHORIZATION_KEY_ID
 *   ALCHEMY_API_KEY                       — Base RPC
 */

const { query, getPool } = require('../config/postgres');
const logger = require('../utils/logger');

// ── USDC on Base ─────────────────────────────────────────────────────────────
const USDC_ADDRESS_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'; // lowercase
const USDC_DECIMALS = 6;
const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

// 2% slippage tolerance: allows for rounding differences between plan price
// and on-chain amount received.
const SLIPPAGE_TOLERANCE = 0.02;

// Idempotency window for on-ramp payments (no immediate tx hash). If the same
// privy_user_id + plan_id lands within this window, treat as duplicate.
const ONRAMP_IDEMPOTENCY_WINDOW_MINUTES = 5;

// ── Lazy singletons ───────────────────────────────────────────────────────────
let _checkoutPrivyClient = null;
let _checkoutSandboxPrivyClient = null;
let _treasuryPrivyClient = null;

/**
 * Return the PrivyClient scoped to the CHECKOUT Privy app (cmvf3ecxm01760flbg4ij8aon).
 * Used exclusively for JWT verification of checkout session tokens.
 *
 * @returns {import('@privy-io/server-auth').PrivyClient}
 */
function getCheckoutClient() {
  if (_checkoutPrivyClient) return _checkoutPrivyClient;

  const appId = process.env.PRIVY_CHECKOUT_APP_ID || process.env.VITE_PRIVY_CHECKOUT_APP_ID;
  const appSecret = process.env.PRIVY_CHECKOUT_APP_SECRET;
  if (!appId || !appSecret) {
    throw new Error('privyCheckout: PRIVY_CHECKOUT_APP_ID / PRIVY_CHECKOUT_APP_SECRET not configured');
  }

  const { PrivyClient } = require('@privy-io/server-auth');
  _checkoutPrivyClient = new PrivyClient(appId, appSecret);
  return _checkoutPrivyClient;
}

/**
 * Return the PrivyClient scoped to the SANDBOX checkout Privy app (cmw0xudj800450gl3i8rywjkm).
 * Used for JWT verification of tokens issued on checkout.codigosdemujeres.com.
 *
 * @returns {import('@privy-io/server-auth').PrivyClient | null}
 */
function getCheckoutSandboxClient() {
  if (_checkoutSandboxPrivyClient) return _checkoutSandboxPrivyClient;

  const appId = process.env.PRIVY_CHECKOUT_SANDBOX_APP_ID;
  const appSecret = process.env.PRIVY_CHECKOUT_SANDBOX_APP_SECRET;
  if (!appId || !appSecret) return null;

  const { PrivyClient } = require('@privy-io/server-auth');
  _checkoutSandboxPrivyClient = new PrivyClient(appId, appSecret);
  return _checkoutSandboxPrivyClient;
}

/**
 * Return the PrivyClient scoped to the TREASURY Privy app (cmvf3jmp301uf0fl6koud8g0y).
 * Used for all server-wallet operations: executeSplit, _earnDeposit.
 *
 * @returns {import('@privy-io/server-auth').PrivyClient}
 */
function getTreasuryClient() {
  if (_treasuryPrivyClient) return _treasuryPrivyClient;

  const appId = process.env.PRIVY_TREASURY_APP_ID;
  const appSecret = process.env.PRIVY_TREASURY_APP_SECRET;
  if (!appId || !appSecret) {
    throw new Error('privyCheckout: PRIVY_TREASURY_APP_ID / PRIVY_TREASURY_APP_SECRET not configured');
  }

  const { PrivyClient } = require('@privy-io/server-auth');
  _treasuryPrivyClient = new PrivyClient(appId, appSecret);
  return _treasuryPrivyClient;
}

/**
 * Return the four split wallet addresses from env, lowercased.
 * Throws if any are missing so misconfiguration is caught at call-time.
 *
 * @returns {{ carlos: string, moises: string, treasury: string, reinversion: string }}
 */
function _splitAddresses() {
  const carlos    = process.env.PRIVY_SPLIT_CARLOS_ADDRESS;
  const moises    = process.env.PRIVY_SPLIT_MOISES_ADDRESS;
  const treasury  = process.env.PRIVY_SPLIT_TREASURY_ADDRESS;
  const reinversion = process.env.PRIVY_SPLIT_REINVERSION_ADDRESS;

  if (!carlos || !moises || !treasury || !reinversion) {
    throw new Error(
      'privyCheckout: PRIVY_SPLIT_CARLOS_ADDRESS / PRIVY_SPLIT_MOISES_ADDRESS / ' +
      'PRIVY_SPLIT_TREASURY_ADDRESS / PRIVY_SPLIT_REINVERSION_ADDRESS not all set'
    );
  }

  return {
    carlos:     carlos.toLowerCase(),
    moises:     moises.toLowerCase(),
    treasury:   treasury.toLowerCase(),
    reinversion: reinversion.toLowerCase(),
  };
}

/**
 * Fetch the USDC Transfer log from a Base transaction and return the
 * recipient + amount, or an error reason.
 *
 * Does NOT verify which recipient the payment went to — that happens in
 * verifyCheckoutPayment after we know which addresses are whitelisted.
 *
 * @param {string} txHash
 * @returns {Promise<{ok:true, recipient:string, amount:number, from:string} | {ok:false, reason:string}>}
 */
async function _fetchUsdcTransfer(txHash) {
  const apiKey = process.env.ALCHEMY_API_KEY;
  if (!apiKey) return { ok: false, reason: 'alchemy_not_configured' };

  const url = `https://base-mainnet.g.alchemy.com/v2/${apiKey}`;

  let receipt;
  try {
    const rpcRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1,
        method: 'eth_getTransactionReceipt',
        params: [txHash],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const j = await rpcRes.json();
    receipt = j.result;
  } catch (err) {
    logger.warn('[privyCheckout] alchemy rpc failed', { err: err.message, txHash });
    return { ok: false, reason: 'rpc_failed' };
  }

  if (!receipt) return { ok: false, reason: 'tx_not_found_or_unconfirmed' };
  if (receipt.status !== '0x1') return { ok: false, reason: 'tx_reverted' };

  // Find any USDC Transfer log — we do NOT pre-filter by recipient here so that
  // the caller can compare against all four split addresses.
  const transferLog = (receipt.logs || []).find(l =>
    String(l.address).toLowerCase() === USDC_ADDRESS_BASE &&
    l.topics?.[0]?.toLowerCase() === ERC20_TRANSFER_TOPIC &&
    l.topics?.length >= 3
  );

  if (!transferLog) return { ok: false, reason: 'no_usdc_transfer_log' };

  const rawAmount = BigInt(transferLog.data);
  const amount    = Number(rawAmount) / Math.pow(10, USDC_DECIMALS);

  // topics[1] = from (padded 32 bytes), topics[2] = to (padded 32 bytes)
  const from      = '0x' + String(transferLog.topics[1]).toLowerCase().replace(/^0x/, '').slice(-40);
  const recipient = '0x' + String(transferLog.topics[2]).toLowerCase().replace(/^0x/, '').slice(-40);

  return { ok: true, recipient, amount, from };
}

/**
 * Return the lowercased wallet addresses linked to a Privy CHECKOUT-app user
 * (embedded + external). Returns [] on any error so callers fail closed.
 *
 * @param {string} privyUserId
 * @returns {Promise<string[]>}
 */
async function _getCheckoutUserWallets(privyUserId) {
  if (!privyUserId) return [];
  try {
    const privyUser = await getCheckoutClient().getUserById(privyUserId);
    const accounts = privyUser?.linkedAccounts || privyUser?.linked_accounts || [];
    return accounts
      .filter(a => a && a.type === 'wallet' && typeof a.address === 'string')
      .map(a => a.address.toLowerCase());
  } catch (err) {
    logger.warn('[privyCheckout] getUserById failed while resolving wallets', { privyUserId, err: err.message });
    return [];
  }
}

/**
 * Record the payment in `checkout_payments` (a lightweight receipts table
 * for the checkout experiment; separate from `checkout_intents` used by the
 * main wallet flow so the two are fully isolated).
 *
 * If the table doesn't exist yet, creation is guarded by a migration — this
 * function will throw and let the caller surface a 500, which is appropriate.
 */
async function _recordPayment({ txHash, planId, pnptvUserId, privyUserId, amountUsd, recipientAddress, buyerEmail, status, kind = 'plan', metadata = {} }) {
  const email = buyerEmail && /.+@.+\..+/.test(buyerEmail) ? buyerEmail.toLowerCase().trim() : null;
  const paymentStatus = status || 'confirmed';
  await query(
    `INSERT INTO checkout_payments
       (tx_hash, plan_id, pnptv_user_id, privy_user_id, amount_usd,
        recipient_address, chain, token, status, created_at, buyer_email, kind, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, 'base', 'USDC', $8, NOW(), $7, $9, $10::jsonb)`,
    [
      txHash,
      planId,
      pnptvUserId ? String(pnptvUserId) : null,
      privyUserId ? String(privyUserId) : null,
      amountUsd,
      recipientAddress,
      email,
      paymentStatus,
      kind,
      JSON.stringify(metadata || {}),
    ]
  );
}

/**
 * Post-confirmation side-effects: Zoho revenue log, on-chain split, Slack notify.
 * Called both from verifyCheckoutPayment when a payment is confirmed, and from
 * paymentReconciliationService when a pending payment is promoted to confirmed.
 * All work is fire-and-forget — never blocks the caller.
 */
function finalizeConfirmedPayment({
  checkoutPaymentId, txHashForRecord, plan, planId,
  pnptvUserId, privyUserId, email, receivedUsd, isOnramp,
}) {
  // Zoho revenue log + CRM sync.
  setImmediate(async () => {
    try {
      const zohoBooks = require('./zohoBooksService');
      if (zohoBooks.isConfigured() && receivedUsd > 0) {
        await zohoBooks.logRevenue({
          buyerUserId: pnptvUserId ? String(pnptvUserId) : null,
          buyerEmail: null,
          buyerName: null,
          buyerUsername: null,
          sku: `PRIME (checkout) — ${planId}`,
          priceCents: Math.round(receivedUsd * 100),
          provider: isOnramp ? 'privy_checkout_onramp' : 'privy_checkout_usdc',
          reference: `checkout_payment:${checkoutPaymentId || txHashForRecord}`,
          notes: `privyUser=${privyUserId || 'unknown'}; mode=${isOnramp ? 'onramp' : 'onchain'}`,
        });
      }
    } catch (err) {
      logger.warn('[privyCheckout] zohoBooksService.logRevenue failed', { txHash: txHashForRecord, err: err.message });
    }
    if (pnptvUserId) {
      try {
        const zohoSync = require('./zohoSyncService');
        await zohoSync.syncOneUser(pnptvUserId);
      } catch (err) {
        logger.warn('[privyCheckout] zohoSyncService.syncOneUser failed', { pnptvUserId, err: err.message });
      }
    }
  });

  // On-chain 35/35/20/10 split — runs for ALL confirmed payments (both
  // on-ramp and BYOUSDC). The split signer is Carlos's TEE wallet, which is
  // also the receiver, so both payment modes deposit into the same wallet
  // and the split executes from there. Kill switch: PRIME_SPLIT_DISABLED=true.
  setImmediate(async () => {
    if (process.env.PRIME_SPLIT_DISABLED === 'true') {
      logger.info('[privyCheckout] split skipped — PRIME_SPLIT_DISABLED', { checkoutPaymentId, amountUsd: receivedUsd });
      await _persistSplitStatus(checkoutPaymentId, { status: 'skipped_killed', details: { reason: 'PRIME_SPLIT_DISABLED' } });
    } else {
      try {
        const result = await executeSplit(receivedUsd, checkoutPaymentId);
        logger.info('[privyCheckout] split executed', { checkoutPaymentId, amountUsd: receivedUsd, isOnramp, result });
      } catch (err) {
        logger.error('[privyCheckout] split failed — manual settle required', {
          checkoutPaymentId, amountUsd: receivedUsd, isOnramp, err: err.message,
        });
        await _persistSplitStatus(checkoutPaymentId, { status: 'failed_all', details: { error: err.message } });
      }
    }
    await new Promise(r => setTimeout(r, 15_000));
    await _triggerEarnDeposits(receivedUsd).catch(err =>
      logger.warn('[privyCheckout] earn deposit error', { err: err.message })
    );
  });

  // Slack payment success notification.
  setImmediate(async () => {
    try {
      const slackOps = require('./slackOpsService');
      let username = null;
      if (pnptvUserId) {
        try {
          const { rows: uRows } = await query(
            'SELECT username FROM users WHERE id = $1 LIMIT 1',
            [String(pnptvUserId)]
          );
          username = uRows[0]?.username || null;
        } catch (_) {}
      }
      await slackOps.notifyPaymentSuccess({
        orderId: checkoutPaymentId ? `PNP-${checkoutPaymentId}` : undefined,
        userId: pnptvUserId ? String(pnptvUserId) : (email || privyUserId || undefined),
        username,
        amount: receivedUsd,
        currency: 'USD',
        plan: plan.display_name || plan.name || planId,
        txId: txHashForRecord,
        provider: isOnramp ? 'Fiat on-ramp (Privy)' : 'Crypto USDC',
      });
    } catch (err) {
      logger.warn('[privyCheckout] slack payment notify failed', { err: err.message });
    }
  });
}

/**
 * Grant plan entitlements to a pnptv user using the same `_fulfillEntitlement`
 * logic path as the main wallet checkout — we reuse `walletCheckoutService`
 * directly, wrapping it in a pool transaction so the DB writes are atomic.
 *
 * entitlementSpec is built from the plan's add_ons array (first add-on wins for
 * now, which covers every single-add-on PRIME/member plan in the catalog).
 */
async function _grantEntitlements({ pnptvUserId, plan, txHash, checkoutPaymentId }) {
  const addOns = Array.isArray(plan.addOns) ? plan.addOns : [];
  if (addOns.length === 0) {
    throw new Error(`privyCheckout: plan ${plan.id} has no add_ons — cannot grant entitlements`);
  }

  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Allow legitimate purchase grants to proceed even when the user already holds
    // lifetime entitlements. The triggers trg_protect_lifetime_entitlements and
    // trg_protect_lifetime_users both respect this session-local flag.
    await client.query(`SET LOCAL "pnptv.superadmin_bypass" = 'true'`);

    const entitlementIds = [];
    let newGrantCount = 0;
    for (const addOn of addOns) {
      // Only skip when the user already holds a LIFETIME entitlement — nothing
      // left to upgrade. For non-lifetime active rows (incl. trials), fall
      // through to the ON CONFLICT UPDATE which correctly extends time and
      // flips is_lifetime when the new grant upgrades the existing coverage.
      const { rows: existing } = await client.query(
        `SELECT id FROM user_entitlements
           WHERE user_id = $1 AND add_on_id = $2
             AND creator_id IS NULL
             AND is_lifetime = true
           LIMIT 1`,
        [String(pnptvUserId), addOn.id]
      );
      if (existing.length > 0) {
        logger.info('[privyCheckout] user already has lifetime entitlement — skipping grant', {
          pnptvUserId, addOnId: addOn.id, existingId: existing[0].id,
        });
        entitlementIds.push(Number(existing[0].id));
        continue;
      }

      const isLifetime = addOn.is_lifetime === true;
      const durationDays = isLifetime ? null : (addOn.duration_days || plan.duration_days || plan.duration || 30);

      // Same insert shape as walletCheckoutService._fulfillEntitlement
      const safeDays = isLifetime ? 30 : (
        Number.isInteger(Number(durationDays)) && Number(durationDays) > 0 && Number(durationDays) <= 3650
          ? Number(durationDays) : 30
      );

      const { rows } = await client.query(
        `INSERT INTO user_entitlements
           (user_id, add_on_id, is_lifetime, expires_at, source_plan_id, source_payment_id, auto_renew, grant_source)
         VALUES (
           $1, $2, $3,
           CASE WHEN $4::boolean THEN NULL ELSE NOW() + ($5::int * INTERVAL '1 day') END,
           $6, $7, $8, $9
         )
         ON CONFLICT (user_id, add_on_id, creator_id) DO UPDATE
           SET expires_at        = CASE WHEN $4::boolean THEN NULL
                                        ELSE GREATEST(user_entitlements.expires_at, NOW()) + ($5::int * INTERVAL '1 day')
                                   END,
               is_lifetime       = user_entitlements.is_lifetime OR EXCLUDED.is_lifetime,
               auto_renew        = EXCLUDED.auto_renew,
               source_payment_id = EXCLUDED.source_payment_id,
               source_plan_id    = EXCLUDED.source_plan_id,
               grant_source      = EXCLUDED.grant_source,
               is_consumed       = false,
               granted_at        = NOW(),
               updated_at        = NOW()
         RETURNING id`,
        [
          String(pnptvUserId),
          addOn.id,
          isLifetime,
          isLifetime,
          safeDays,
          plan.id,
          `checkout_payment:${checkoutPaymentId || txHash}`,
          !isLifetime,
          `wallet_checkout:privy_checkout`,
        ]
      );

      if (rows[0]?.id) { entitlementIds.push(Number(rows[0].id)); newGrantCount++; }
    }

    // Sync users.tier for admin display — mirror the tier string from the
    // highest-tier add-on. Same approach as entitlementAccessService.
    const tierAddOn = addOns.find(a => a.id === 'prime') || addOns.find(a => a.id === 'pnp-member');
    if (tierAddOn) {
      const tierValue = tierAddOn.id === 'prime' ? 'PRIME' : 'member';
      await client.query(
        `UPDATE users SET tier = $1, subscription_status = 'active', updated_at = NOW() WHERE id = $2
           AND tier NOT IN ('PRIME', 'banned')`,
        [tierValue, String(pnptvUserId)]
      );
    }

    await client.query('COMMIT');
    return { ids: entitlementIds, newGrantCount };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Invalidate per-user entitlement + tier caches after grant.
 * Mirrors entitlementAccessService.invalidateCache — we call it separately
 * so this service has no hard dependency on that module.
 */
async function _invalidateUserCache(userId) {
  try {
    const { cache } = require('../config/redis');
    const uid = String(userId);
    const keysToDelete = [
      `user_label:${uid}`,
      `tier_check:${uid}`,
      `user:session:${uid}`,
    ];
    await Promise.allSettled(keysToDelete.map(k => cache.del(k)));
    // Wildcard-style pattern delete for ent:<uid>:* entries
    if (cache.keys) {
      const pattern = `ent:${uid}:*`;
      const keys = await cache.keys(pattern).catch(() => []);
      if (keys.length) await Promise.allSettled(keys.map(k => cache.del(k)));
    }
  } catch { /* non-fatal */ }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Max open (pending / needs_review) on-ramp payments one buyer may hold at a
 * time. Pending rows cost nothing to create, so without a cap a single
 * account could flood the reconciler with decoy rows for common price points.
 */
const MAX_OPEN_PENDING_PER_BUYER = 3;

function _syntheticTxHash(privyUserId, ref) {
  const crypto = require('crypto');
  return '0x' + crypto
    .createHash('sha256')
    .update(`onramp:${privyUserId}:${ref}:${Date.now()}:${crypto.randomBytes(8).toString('hex')}`)
    .digest('hex');
}

/**
 * Record a `pending` on-ramp payment. Nothing is granted here: the card was
 * only accepted by the on-ramp provider. The reconciliation worker promotes
 * the row to `confirmed` once a matching USDC inflow lands on-chain, and only
 * then fulfils it (fulfillCheckoutPayment).
 *
 * @param {object} opts
 * @param {'plan'|'tokens'|'call'} opts.kind
 * @param {string} opts.refId          — plan id, `tokens:<pkg>` or `call:<pkg>`
 * @param {string} opts.privyUserId
 * @param {string|null} opts.pnptvUserId
 * @param {string|null} opts.email
 * @param {number} opts.amountUsd      — expected net amount (catalog price)
 * @param {object} [opts.metadata]     — fulfilment args
 * @param {string} [opts.label]        — human label for Slack
 * @param {string|null} [opts.embeddedWalletAddress] — Privy embedded wallet address that
 *   received the on-ramp USDC deposit. When provided the reconcile worker matches inflows
 *   at THIS address instead of (or in addition to) the Carlos split wallet.
 */
async function createPendingCheckoutPayment({ kind, refId, privyUserId, pnptvUserId, email, amountUsd, metadata = {}, label, embeddedWalletAddress = null }) {
  if (!privyUserId || typeof privyUserId !== 'string') return { ok: false, reason: 'invalid_privy_user_id' };
  if (!amountUsd || amountUsd <= 0) return { ok: false, reason: 'price_invalid' };

  const recipient = (process.env.PRIVY_SPLIT_CARLOS_ADDRESS || '').toLowerCase();
  if (!recipient) {
    logger.error('[privyCheckout] onramp: PRIVY_SPLIT_CARLOS_ADDRESS not configured');
    return { ok: false, reason: 'receiver_not_configured' };
  }

  // Idempotency: a double-click / retry for the same item within the window
  // returns the row already created instead of a second one.
  const { rows: dupRows } = await query(
    `SELECT id, status FROM checkout_payments
       WHERE privy_user_id = $1 AND plan_id = $2
         AND created_at > NOW() - INTERVAL '${ONRAMP_IDEMPOTENCY_WINDOW_MINUTES} minutes'
       ORDER BY created_at DESC LIMIT 1`,
    [privyUserId, refId]
  );
  if (dupRows.length > 0) {
    logger.info('[privyCheckout] onramp duplicate within window — returning existing row', {
      refId, privyUserId, existingId: dupRows[0].id,
    });
    return { ok: true, alreadyConfirmed: true, pending: dupRows[0].status === 'pending', checkoutPaymentId: dupRows[0].id };
  }

  const { rows: openRows } = await query(
    `SELECT count(*)::int AS n FROM checkout_payments
       WHERE status IN ('pending', 'needs_review')
         AND (privy_user_id = $1 OR ($2::text IS NOT NULL AND pnptv_user_id = $2::text))`,
    [privyUserId, pnptvUserId ? String(pnptvUserId) : null]
  );
  if ((openRows[0]?.n || 0) >= MAX_OPEN_PENDING_PER_BUYER) {
    logger.warn('[privyCheckout] too many open pending payments for buyer', { privyUserId, pnptvUserId });
    return { ok: false, reason: 'too_many_pending' };
  }

  // Meld routes USDC to the user's Privy embedded wallet rather than directly
  // to the split wallet. If the frontend didn't send the address (useWallets()
  // race condition — wallet created during on-ramp, React state not yet updated),
  // look it up from Privy's API so the reconciler can watch the right address.
  if (!embeddedWalletAddress) {
    try {
      const privyUser = await getCheckoutClient().getUserById(privyUserId);
      const accounts = privyUser?.linkedAccounts || privyUser?.linked_accounts || [];
      const embeddedAcct = accounts.find(
        a => a.type === 'wallet' && a.wallet_client_type === 'privy' && typeof a.address === 'string'
      );
      if (embeddedAcct?.address && /^0x[a-fA-F0-9]{40}$/.test(embeddedAcct.address)) {
        embeddedWalletAddress = embeddedAcct.address.toLowerCase();
        logger.info('[privyCheckout] onramp: resolved embedded wallet via Privy API', { privyUserId, embeddedWalletAddress });
      }
    } catch (err) {
      logger.warn('[privyCheckout] onramp: embedded wallet lookup failed — reconciler will fall back to Carlos address', { privyUserId, err: err.message });
    }
  }

  const txHash = _syntheticTxHash(privyUserId, refId);
  let checkoutPaymentId = null;
  try {
    await _recordPayment({
      txHash,
      planId: refId,
      pnptvUserId: pnptvUserId || null,
      privyUserId,
      amountUsd,
      recipientAddress: recipient,
      buyerEmail: email || null,
      status: 'pending',
      kind,
      metadata: {
        ...metadata,
        mode: 'onramp',
        ...(embeddedWalletAddress && /^0x[a-fA-F0-9]{40}$/.test(embeddedWalletAddress)
          ? { embeddedWalletAddress: embeddedWalletAddress.toLowerCase() }
          : {}),
      },
    });
    const { rows } = await query(`SELECT id FROM checkout_payments WHERE tx_hash = $1 LIMIT 1`, [txHash]);
    checkoutPaymentId = rows[0]?.id || null;
  } catch (err) {
    if (err.code === '23505') return { ok: true, alreadyConfirmed: true, pending: true };
    throw err;
  }

  setImmediate(async () => {
    try {
      const slackOps = require('./slackOpsService');
      if (slackOps.notifyPaymentPending) {
        await slackOps.notifyPaymentPending({
          orderId: checkoutPaymentId ? `PNP-${checkoutPaymentId}` : undefined,
          userId: pnptvUserId ? String(pnptvUserId) : (email || privyUserId || undefined),
          amount: amountUsd,
          currency: 'USD',
          plan: label || refId,
          provider: 'Fiat on-ramp (Privy)',
        });
      }
    } catch (err) {
      logger.warn('[privyCheckout] slack pending notify failed', { err: err.message });
    }
  });

  return { ok: true, pending: true, checkoutPaymentId, entitlementIds: [], wasAlreadyActive: false };
}

/**
 * Attempt to sweep USDC from a user's Privy embedded wallet to the Carlos split
 * wallet via Privy's server-side wallet API + authorization key.
 *
 * This is best-effort: if the sweep fails for any reason (key misconfigured,
 * insufficient balance after fees, network blip) the caller MUST still fulfil
 * the membership — the user already paid via the on-ramp.
 *
 * @param {string} embeddedWalletAddress — 0x address of the user's embedded wallet
 * @param {string} walletId              — Privy wallet ID (from linked_accounts)
 * @param {number} amountUsd             — amount to sweep (USDC, 1:1 with USD)
 * @returns {Promise<{ok:true, txHash:string}|{ok:false, reason:string}>}
 */
async function _sweepEmbeddedWalletToCarlos(embeddedWalletAddress, walletId, amountUsd) {
  const appId     = process.env.PRIVY_CHECKOUT_APP_ID || process.env.VITE_PRIVY_CHECKOUT_APP_ID;
  const appSecret = process.env.PRIVY_CHECKOUT_APP_SECRET;
  const authKeyRaw = process.env.PRIVY_CHECKOUT_AUTHORIZATION_KEY;
  const authKeyId  = process.env.PRIVY_CHECKOUT_AUTHORIZATION_KEY_ID;
  const carlosAddr = (process.env.PRIVY_SPLIT_CARLOS_ADDRESS || '').toLowerCase();

  if (!appId || !appSecret) return { ok: false, reason: 'checkout_client_not_configured' };
  if (!authKeyRaw || !authKeyId) return { ok: false, reason: 'authorization_key_not_configured' };
  if (!carlosAddr) return { ok: false, reason: 'carlos_address_not_configured' };
  if (!walletId) return { ok: false, reason: 'wallet_id_missing' };
  if (!amountUsd || amountUsd <= 0) return { ok: false, reason: 'invalid_amount' };

  try {
    const { encodeFunctionData, parseUnits } = require('viem');

    const amountStr = amountUsd.toFixed(6);
    const amountWei = parseUnits(amountStr, USDC_DECIMALS);
    const data = encodeFunctionData({
      abi: USDC_TRANSFER_ABI,
      functionName: 'transfer',
      args: [carlosAddr, amountWei],
    });

    // Build the transaction payload (the body we send to Privy and also sign).
    const txPayload = {
      method: 'eth_sendTransaction',
      caip2: 'eip155:8453',
      params: {
        transaction: {
          from:    embeddedWalletAddress.toLowerCase(),
          to:      '0x' + USDC_ADDRESS_BASE.replace(/^0x/, ''),
          data,
          value:   '0x0',
          chainId: 8453,
        },
      },
    };

    // The authorization key is stored with a "wallet-auth:" prefix.
    const pemKey = authKeyRaw.startsWith('wallet-auth:')
      ? authKeyRaw.slice('wallet-auth:'.length)
      : authKeyRaw;

    // Sign the request body with ES256 (P-256) using the authorization key.
    const crypto = require('crypto');
    const bodyStr = JSON.stringify(txPayload);

    const sign = crypto.createSign('SHA256');
    sign.update(bodyStr);
    sign.end();
    // The key may be PKCS#8 PEM or base64-DER — normalize to PEM if needed.
    let pemForSigning = pemKey;
    if (!pemKey.includes('-----')) {
      // Raw base64 DER → wrap as PKCS#8
      pemForSigning = `-----BEGIN PRIVATE KEY-----\n${pemKey.replace(/(.{64})/g, '$1\n')}\n-----END PRIVATE KEY-----`;
    }
    const sigDer = sign.sign({ key: pemForSigning, dsaEncoding: 'der' });
    const sigBase64 = sigDer.toString('base64url');

    const authHeader = 'Basic ' + Buffer.from(`${appId}:${appSecret}`).toString('base64');
    const resp = await fetch(`https://api.privy.io/v1/wallets/${walletId}/rpc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': authHeader,
        'privy-app-id': appId,
        'privy-authorization-key-id': authKeyId,
        'privy-authorization-signature': sigBase64,
      },
      body: bodyStr,
      signal: AbortSignal.timeout(30_000),
    });

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      logger.warn('[privyCheckout] sweep embedded wallet failed — HTTP error', {
        embeddedWalletAddress, walletId, amountUsd, status: resp.status, body: errBody,
      });
      return { ok: false, reason: `privy_rpc_error:${resp.status}`, detail: errBody };
    }

    const j = await resp.json();
    const txHash = j?.data?.hash || j?.hash || null;
    if (!txHash) {
      logger.warn('[privyCheckout] sweep embedded wallet — no tx hash in response', {
        embeddedWalletAddress, walletId, response: JSON.stringify(j).slice(0, 300),
      });
      return { ok: false, reason: 'no_tx_hash_in_response' };
    }

    logger.info('[privyCheckout] embedded wallet sweep to Carlos succeeded', {
      embeddedWalletAddress, walletId, amountUsd, txHash,
    });
    return { ok: true, txHash };

  } catch (err) {
    logger.warn('[privyCheckout] sweep embedded wallet threw', {
      embeddedWalletAddress, walletId, amountUsd, err: err.message,
    });
    return { ok: false, reason: 'exception', detail: err.message };
  }
}

async function _sendPlanReceipt({ pnptvUserId, plan, amountUsd, txHash, provider }) {
  try {
    const { rows } = await query(
      'SELECT email, username, language FROM users WHERE id = $1 LIMIT 1',
      [String(pnptvUserId)]
    );
    const u = rows[0];
    if (!u?.email) return;
    const emailSvc = require('./emailservice');
    if (await emailSvc.isSuppressed(u.email)) return;
    const addOns = Array.isArray(plan.addOns) ? plan.addOns : [];
    const isLifetime = addOns.some(a => a.is_lifetime === true);
    const durationDays = isLifetime ? null : (addOns[0]?.duration_days || plan.duration_days || plan.duration || 30);
    const expiryDate = (!isLifetime && durationDays)
      ? new Date(Date.now() + Number(durationDays) * 86400 * 1000)
      : null;
    await emailSvc.sendPurchaseConfirmationEmail({
      to: u.email,
      customerName: u.username || 'Member',
      planName: plan.name,
      amount: amountUsd,
      currency: 'USD',
      transactionId: txHash,
      provider,
      language: u.language || 'en',
      expiryDate,
      isLifetime,
    });
  } catch (err) {
    logger.warn('[privyCheckout] purchase email failed', { err: err.message });
  }
}

async function _fulfillPlan(row, { sendReceipt }) {
  const PlanModel = require('../models/planModel');
  const mode = row.metadata?.mode;
  let plan = null;
  try { plan = await PlanModel.getById(row.plan_id); } catch (err) {
    logger.warn('[privyCheckout] plan load failed during fulfilment', { planId: row.plan_id, err: err.message });
  }

  if (!plan || !Array.isArray(plan.addOns) || plan.addOns.length === 0) {
    // Plan missing / retired — conservative pnp-member grant proportional to
    // what was paid so the buyer gets something; flagged in logs for review.
    const amount = Number(row.amount_usd) || 0;
    const safeDays = amount >= 40 ? 365 : amount >= 15 ? 30 : 14;
    await query(
      `INSERT INTO user_entitlements
         (user_id, add_on_id, is_lifetime, expires_at, source_plan_id,
          source_payment_id, auto_renew, grant_source)
       VALUES ($1, 'pnp-member', false, NOW() + ($2::int * INTERVAL '1 day'),
               $3, $4, true, 'checkout_claim:fallback')
       ON CONFLICT (user_id, add_on_id, creator_id) DO UPDATE
         SET expires_at = GREATEST(user_entitlements.expires_at, NOW()) + ($2::int * INTERVAL '1 day'),
             is_consumed = false,
             grant_source = 'checkout_claim:fallback',
             updated_at  = NOW()`,
      [String(row.pnptv_user_id), safeDays, row.plan_id, `checkout_payment:${row.id}`]
    );
    await _invalidateUserCache(row.pnptv_user_id);
    logger.warn('[privyCheckout] plan unavailable — used fallback grant', {
      checkoutPaymentId: row.id, planId: row.plan_id, amountUsd: amount, safeDays,
    });
    return { entitlementIds: [], wasAlreadyActive: false };
  }

  const grant = await _grantEntitlements({
    pnptvUserId: row.pnptv_user_id, plan, txHash: row.tx_hash, checkoutPaymentId: row.id,
  });
  await _invalidateUserCache(row.pnptv_user_id);

  if (row.plan_id === 'lifetime50' && row.pnptv_user_id) {
    try {
      await require('./welcomeOfferService').markPurchased(row.pnptv_user_id);
    } catch (e) {
      logger.warn('[privyCheckout] welcome50 markPurchased failed', { userId: row.pnptv_user_id, err: e.message });
    }
  }

  const provider = mode === 'onramp' ? 'privy_checkout_onramp' : 'privy_checkout_usdc';
  if (sendReceipt) {
    setImmediate(() => _sendPlanReceipt({
      pnptvUserId: row.pnptv_user_id, plan, amountUsd: Number(row.amount_usd), txHash: row.tx_hash, provider,
    }));
  }

  // Zoho / split / Slack. The on-chain split only runs for on-ramp rows (the
  // deposit lands entirely in Carlos's wallet); legacy and orphan rows keep
  // their previous behaviour of no automatic split.
  finalizeConfirmedPayment({
    checkoutPaymentId: row.id,
    txHashForRecord: row.tx_hash,
    plan,
    planId: row.plan_id,
    pnptvUserId: row.pnptv_user_id,
    privyUserId: row.privy_user_id,
    email: row.buyer_email,
    receivedUsd: Number(row.amount_usd),
    isOnramp: mode === 'onramp',
  });

  return { entitlementIds: grant.ids, wasAlreadyActive: grant.newGrantCount === 0 };
}

async function _fulfillTokens(row) {
  const { TOKEN_PACKAGES } = require('./dashTokenService');
  const tokenLedgerService = require('./tokenLedgerService');
  const packageId = row.metadata?.packageId;
  const pkg = TOKEN_PACKAGES.find(p => p.id === packageId);
  if (!pkg) throw new Error(`unknown token package ${packageId}`);

  const sourceKey = `checkout_payment:${row.id}`;
  const { rowCount } = await query(
    `INSERT INTO token_purchases
       (user_id, tokens_credited, usd_amount, btcpay_invoice_id, status, payment_method)
     VALUES ($1, $2, $3, $4, 'settled', 'usdc')
     ON CONFLICT (btcpay_invoice_id) DO NOTHING`,
    [String(row.pnptv_user_id), pkg.tokens, pkg.usd, sourceKey]
  );
  if (rowCount === 0) return { alreadyProcessed: true };

  const credit = await tokenLedgerService.credit({
    userId: String(row.pnptv_user_id),
    reason: 'purchase',
    balanceDelta: pkg.tokens,
    sourceType: 'checkout_meld',
    sourceId: sourceKey,
    actorId: 'user',
    metadata: { packageId, source: 'meld_checkout', privyUserId: row.privy_user_id, checkoutPaymentId: row.id },
  });
  return { tokensCredited: pkg.tokens, newBalance: credit?.balance_after ?? null };
}

async function _fulfillCreatorSub(row) {
  const creatorId = row.metadata?.creatorId;
  if (!creatorId) throw new Error('_fulfillCreatorSub: missing creatorId in metadata');

  const durationDays = 30;
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `INSERT INTO user_entitlements
         (user_id, add_on_id, creator_id, is_lifetime, expires_at,
          source_plan_id, source_payment_id, auto_renew, grant_source)
       VALUES (
         $1, 'creator-subscription', $2, false,
         NOW() + ($3::int * INTERVAL '1 day'),
         $4, $5, false, 'wallet_checkout:privy_checkout'
       )
       ON CONFLICT (user_id, add_on_id, creator_id) DO UPDATE
         SET expires_at        = GREATEST(user_entitlements.expires_at, NOW()) + ($3::int * INTERVAL '1 day'),
             is_lifetime       = false,
             auto_renew        = false,
             source_payment_id = EXCLUDED.source_payment_id,
             grant_source      = EXCLUDED.grant_source,
             is_consumed       = false,
             granted_at        = NOW(),
             updated_at        = NOW()
       RETURNING id`,
      [
        String(row.pnptv_user_id),
        String(creatorId),
        durationDays,
        `creator_sub:${creatorId}`,
        `checkout_payment:${row.id}`,
      ]
    );

    await client.query('COMMIT');

    setImmediate(async () => {
      try {
        const {
          CREATOR_REVENUE_RATE, EARNINGS_HOLD_HOURS,
        } = require('../config/monetizationConfig');
        const gross = Number(row.amount_usd);
        const amountCreator = Math.round(gross * CREATOR_REVENUE_RATE * 100) / 100;
        const amountPlatform = Math.round((gross - amountCreator) * 100) / 100;
        const sourcePaymentId = `checkout_payment:${row.id}`;
        const earningsPool = await getPool().connect();
        try {
          await earningsPool.query(
            `INSERT INTO creator_earnings
               (creator_id, amount_gross, amount_creator, amount_platform, status,
                available_at, source_payment_id, period_month)
             VALUES ($1, $2, $3, $4, 'holding', NOW() + ($5 || ' hours')::interval, $6,
                     date_trunc('month', CURRENT_DATE))
             ON CONFLICT (source_payment_id, creator_id) WHERE source_payment_id IS NOT NULL
               DO NOTHING`,
            [String(creatorId), gross, amountCreator, amountPlatform,
             String(EARNINGS_HOLD_HOURS), sourcePaymentId]
          );
        } finally {
          earningsPool.release();
        }
      } catch (err) {
        logger.warn('[privyCheckout] creator_earnings insert failed for creator_sub', {
          creatorId, checkoutPaymentId: row.id, err: err.message,
        });
      }
    });

    await _invalidateUserCache(row.pnptv_user_id);
    return { entitlementId: rows[0]?.id ? Number(rows[0].id) : null, wasAlreadyActive: false };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function _fulfillCall(row) {
  const { fulfillMeldCallBooking } = require('./walletCheckoutService');
  const m = row.metadata || {};
  return fulfillMeldCallBooking({
    pnptvUserId: row.pnptv_user_id,
    privyUserId: row.privy_user_id,
    packageId: m.packageId,
    creatorId: m.creatorId,
    startAt: m.startAt || null,
    endAt: m.endAt || null,
    clientNotes: m.clientNotes || null,
    email: row.buyer_email,
    sourceKey: `checkout_payment:${row.id}`,
    slotId: m.slotId ? Number(m.slotId) : null,
  });
}

async function _fulfillDonation(row) {
  const amount = Number(row.amount_usd);
  const { rows: donRows } = await query(
    `INSERT INTO donations (user_id, amount_usd, tx_hash, privy_user_id, status, created_at)
     VALUES ($1, $2, $3, $4, 'confirmed', NOW())
     ON CONFLICT (tx_hash) DO UPDATE SET status = 'confirmed'
     RETURNING id`,
    [row.pnptv_user_id, amount, row.tx_hash, row.privy_user_id || null]
  );
  const donationId = donRows[0]?.id || null;

  setImmediate(async () => {
    try {
      const donationService = require('./donationService');
      if (row.pnptv_user_id) {
        await donationService.awardDonorBadge(row.pnptv_user_id).catch(() => {});
        await donationService.postShoutout(row.pnptv_user_id, amount).catch(() => {});
      }
    } catch (err) {
      logger.warn('[privyCheckout] donation side-effects failed', { err: err.message });
    }
  });

  return { donationId, amountUsd: amount };
}

/**
 * Deliver what a CONFIRMED checkout payment bought. Idempotent: the row is
 * claimed via `fulfilled_at` before any side-effect, so concurrent callers
 * (reconciler, claim-on-login, admin resolve) cannot double-deliver. On
 * failure the claim is released so a later pass can retry.
 *
 * @param {number|string} checkoutPaymentId
 * @param {{ sendReceipt?: boolean }} [opts]
 * @returns {Promise<{ fulfilled: boolean, reason?: string, [k: string]: any }>}
 */
async function fulfillCheckoutPayment(checkoutPaymentId, { sendReceipt = true } = {}) {
  const { rows } = await query(
    `UPDATE checkout_payments
        SET fulfilled_at = NOW()
      WHERE id = $1
        AND status = 'confirmed'
        AND pnptv_user_id IS NOT NULL
        AND fulfilled_at IS NULL
      RETURNING id, kind, plan_id, pnptv_user_id, privy_user_id, amount_usd,
                tx_hash, buyer_email, metadata`,
    [checkoutPaymentId]
  );
  const row = rows[0];
  if (!row) return { fulfilled: false, reason: 'not_fulfillable_or_already_fulfilled' };

  try {
    let result;
    const kind = row.kind || 'plan';
    if (kind === 'tokens') result = await _fulfillTokens(row);
    else if (kind === 'call') result = await _fulfillCall(row);
    else if (kind === 'creator_sub') result = await _fulfillCreatorSub(row);
    else if (kind === 'donation') result = await _fulfillDonation(row);
    else result = await _fulfillPlan(row, { sendReceipt });

    if (kind !== 'plan') {
      setImmediate(async () => {
        try {
          const slackOps = require('./slackOpsService');
          await slackOps.notifyPaymentSuccess({
            orderId: `PNP-${row.id}`,
            userId: String(row.pnptv_user_id),
            amount: Number(row.amount_usd),
            currency: 'USD',
            plan: row.plan_id,
            txId: row.tx_hash,
            provider: 'Fiat on-ramp (Privy)',
          });
        } catch (err) {
          logger.warn('[privyCheckout] slack payment notify failed', { err: err.message });
        }
      });
    }

    logger.info('[privyCheckout] checkout payment fulfilled', {
      checkoutPaymentId: row.id, kind, refId: row.plan_id, pnptvUserId: row.pnptv_user_id,
    });
    return { fulfilled: true, kind, ...result };
  } catch (err) {
    // Release the fulfilled_at claim so the retry pass can pick this up again,
    // AND persist the exception message into failure_reason so ops has at-a-glance
    // visibility into why a particular row keeps bouncing.
    await query(
      `UPDATE checkout_payments
          SET fulfilled_at = NULL,
              failure_reason = $2
        WHERE id = $1`,
      [row.id, `fulfillment_error: ${String(err.message || err).slice(0, 500)}`]
    ).catch(() => {});
    logger.error('[privyCheckout] fulfilment failed — will retry', {
      checkoutPaymentId: row.id, err: err.message,
    });
    throw err;
  }
}

/**
 * Verify a checkout plan payment.
 *
 * Two modes:
 *   • On-chain (txHash provided): BYOUSDC path — fetches the Base USDC
 *     Transfer log, verifies the recipient is a split wallet, the sender is a
 *     wallet linked to the authenticated Privy user, and the amount matches.
 *     Recorded as `confirmed` and fulfilled immediately.
 *   • On-ramp (no txHash): fiat-card flow via Privy useDepositFunds. Recorded
 *     as `pending`; NOTHING is granted until the reconciliation worker matches
 *     a real USDC inflow (see privyCheckoutReconcileService).
 */
async function verifyCheckoutPayment({ txHash, planId, privyUserId, pnptvUserId, email, embeddedWalletAddress = null, onrampResult = null }) {
  const isOnramp = !txHash;

  if (!isOnramp) {
    if (typeof txHash !== 'string' || !/^0x[a-fA-F0-9]{64}$/.test(txHash)) {
      return { ok: false, reason: 'invalid_tx_hash' };
    }
  } else if (!privyUserId || typeof privyUserId !== 'string') {
    return { ok: false, reason: 'invalid_privy_user_id' };
  }
  if (!planId || typeof planId !== 'string') {
    return { ok: false, reason: 'invalid_plan_id' };
  }

  const PlanModel = require('../models/planModel');
  const plan = await PlanModel.getById(planId);
  if (!plan) return { ok: false, reason: 'plan_not_found' };
  if (!plan.active) return { ok: false, reason: 'plan_inactive' };

  const expectedAmountUsd = Number(plan.price);
  if (!expectedAmountUsd || expectedAmountUsd <= 0) {
    return { ok: false, reason: 'plan_price_invalid' };
  }

  // lifetime50 is server-side gated. It's purchasable only when the flash50
  // 2h window is active OR the caller is inside their welcome50 signup window.
  // Blocks drive-by purchases via planId swap when neither offer is live.
  if (planId === 'lifetime50') {
    const welcomeOfferService = require('./welcomeOfferService');
    const flashOfferService   = require('./flashOfferService');

    let targetUserId = pnptvUserId;
    if (!targetUserId && privyUserId) {
      const { rows: linkRows } = await query(
        `SELECT id FROM users WHERE privy_user_id = $1 LIMIT 1`,
        [privyUserId]
      );
      targetUserId = linkRows[0]?.id || null;
    }

    const flashActive = flashOfferService.isActive();
    const welcome     = await welcomeOfferService.checkEligibility(targetUserId);

    if (!flashActive && !welcome.eligible) {
      logger.warn('[privyCheckout] lifetime50 purchase rejected — no active offer', {
        pnptvUserId: targetUserId, privyUserId,
        flashActive, welcomeReason: welcome.reason,
      });
      return { ok: false, reason: 'offer_not_active', detail: welcome.reason };
    }
  }

  if (isOnramp) {
    return createPendingCheckoutPayment({
      kind: 'plan',
      refId: planId,
      privyUserId,
      pnptvUserId,
      email,
      amountUsd: expectedAmountUsd,
      label: plan.display_name || plan.name || planId,
      embeddedWalletAddress,
      metadata: onrampResult ? { onramp: onrampResult } : {},
    });
  }

  // ── On-chain mode ─────────────────────────────────────────────────────────
  const { rows: existingRows } = await query(
    `SELECT id, status FROM checkout_payments WHERE lower(tx_hash) = lower($1) LIMIT 1`,
    [txHash]
  );
  if (existingRows.length > 0) {
    logger.info('[privyCheckout] tx already processed — returning idempotent ok', {
      txHash, existingId: existingRows[0].id,
    });
    return { ok: true, alreadyConfirmed: true, checkoutPaymentId: existingRows[0].id };
  }

  const txResult = await _fetchUsdcTransfer(txHash);
  if (!txResult.ok) {
    logger.warn('[privyCheckout] on-chain verification failed', { txHash, reason: txResult.reason });
    return { ok: false, reason: txResult.reason };
  }

  const recipient = txResult.recipient;
  const receivedUsd = txResult.amount;

  const splits = _splitAddresses();
  const whitelisted = Object.values(splits);
  if (!whitelisted.includes(recipient.toLowerCase())) {
    logger.error('[privyCheckout] SECURITY: tx recipient not in split wallet whitelist', {
      txHash, recipient, whitelist: whitelisted,
    });
    return { ok: false, reason: 'recipient_not_whitelisted' };
  }

  // The sender must be a wallet linked to the authenticated Privy checkout
  // user. Without this, anyone could claim someone else's USDC transfer to a
  // split wallet (another buyer's on-ramp deposit, or our own split legs)
  // simply by submitting its tx hash.
  const sender = String(txResult.from || '').toLowerCase();
  if (whitelisted.includes(sender)) {
    logger.error('[privyCheckout] SECURITY: tx sender is an internal split wallet', { txHash, sender });
    return { ok: false, reason: 'sender_not_linked_to_user' };
  }
  const userWallets = await _getCheckoutUserWallets(privyUserId);
  if (!userWallets.includes(sender)) {
    logger.error('[privyCheckout] SECURITY: tx sender not linked to privy user', {
      txHash, sender, privyUserId,
    });
    return { ok: false, reason: 'sender_not_linked_to_user' };
  }

  const delta = Math.abs(receivedUsd - expectedAmountUsd) / expectedAmountUsd;
  if (delta > SLIPPAGE_TOLERANCE) {
    logger.error('[privyCheckout] amount mismatch', {
      txHash, planId, expectedAmountUsd, receivedUsd, delta,
    });
    return { ok: false, reason: 'amount_mismatch', expected: expectedAmountUsd, received: receivedUsd };
  }

  let checkoutPaymentId = null;
  try {
    await _recordPayment({
      txHash,
      planId,
      pnptvUserId: pnptvUserId || null,
      privyUserId: privyUserId || null,
      amountUsd: receivedUsd,
      recipientAddress: recipient,
      buyerEmail: email || null,
      status: 'confirmed',
      kind: 'plan',
      metadata: { mode: 'onchain', sender },
    });
    const { rows: newRows } = await query(
      `SELECT id FROM checkout_payments WHERE tx_hash = $1 LIMIT 1`,
      [txHash]
    );
    checkoutPaymentId = newRows[0]?.id || null;
  } catch (err) {
    if (err.code === '23505') {
      logger.info('[privyCheckout] payment insert race — treating as already confirmed', { txHash });
      return { ok: true, alreadyConfirmed: true };
    }
    throw err;
  }

  if (!pnptvUserId) {
    // Linked later by claimPendingCheckoutPayments (email match on login).
    logger.warn('[privyCheckout] payment recorded but no pnptv user — fulfilment deferred', {
      txHash, planId, privyUserId,
    });
    return { ok: true, entitlementIds: [], checkoutPaymentId, wasAlreadyActive: false, pending: false };
  }

  const result = await fulfillCheckoutPayment(checkoutPaymentId);
  return {
    ok: true,
    entitlementIds: result.entitlementIds || [],
    checkoutPaymentId,
    wasAlreadyActive: !!result.wasAlreadyActive,
    pending: false,
  };
}

// ── Split executor ───────────────────────────────────────────────────────────
//
// Sends USDC from Carlos's server wallet (35% receiver) to Moi (35%),
// Treasury (20%), and Reinversion (10%). Uses the Privy server-auth SDK's
// ethereum.sendTransaction with the configured authorization key.
//
// NOTE: this assumes the on-ramp provider deposits full plan price to Carlos's
// wallet, and the split is executed afterward. On-chain tx fees come from
// Carlos's wallet gas balance.

const USDC_TRANSFER_ABI = [
  {
    name: 'transfer',
    type: 'function',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
];

const USDC_BALANCE_OF_ABI = [
  {
    name: 'balanceOf',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
];

let _basePublicClient = null;
function _getBasePublicClient() {
  if (_basePublicClient) return _basePublicClient;
  const { createPublicClient, http } = require('viem');
  const { base } = require('viem/chains');
  const key = process.env.ALCHEMY_API_KEY;
  if (!key) throw new Error('_getBasePublicClient: ALCHEMY_API_KEY not set');
  _basePublicClient = createPublicClient({
    chain: base,
    transport: http(`https://base-mainnet.g.alchemy.com/v2/${key}`),
  });
  return _basePublicClient;
}

async function _readCarlosUsdcBalance() {
  const carlosAddr = (process.env.PRIVY_SPLIT_CARLOS_ADDRESS || '').toLowerCase();
  if (!carlosAddr) throw new Error('_readCarlosUsdcBalance: PRIVY_SPLIT_CARLOS_ADDRESS not set');
  const raw = await _getBasePublicClient().readContract({
    address: '0x' + USDC_ADDRESS_BASE.replace(/^0x/, ''),
    abi: USDC_BALANCE_OF_ABI,
    functionName: 'balanceOf',
    args: [carlosAddr],
  });
  return Number(raw) / Math.pow(10, USDC_DECIMALS);
}

async function _persistSplitStatus(checkoutPaymentId, outcome) {
  if (!checkoutPaymentId) return;
  try {
    await query(
      `UPDATE checkout_payments
          SET split_status = $2,
              split_details = split_details || $3::jsonb
        WHERE id = $1`,
      [checkoutPaymentId, outcome.status, JSON.stringify(outcome.details || {})]
    );
  } catch (err) {
    logger.warn('[privyCheckout] split status persist failed', { checkoutPaymentId, err: err.message });
  }
}

/**
 * Execute the 35/20/10 split from Carlos's wallet. The first 35% is kept
 * (it's already in Carlos's wallet from the on-ramp deposit).
 *
 * @param {number} totalAmountUsd — total payment amount in USD (= USDC)
 * @returns {Promise<Array<{recipient: string, pct: number, hash: string}>>}
 */
// ── Treasury guards ───────────────────────────────────────────────────────────

const SWEEP_ADDRESS = '0x2f4e6b23816d439311ab39f335c6ae9c03b9dc46'; // lowercase

function _allowedRecipients() {
  const splits = _splitAddresses();
  const extra = (process.env.TREASURY_EXTRA_ALLOWED_RECIPIENTS || '')
    .split(',').map(a => a.trim().toLowerCase()).filter(Boolean);
  return new Set([...Object.values(splits), ...extra]);
}

function _sweepAllowedIps() {
  return (process.env.TREASURY_SWEEP_ALLOWED_IPS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
}

async function _auditTreasuryTx({ type, toAddress, amountUsd, txHash, reference, triggeredBy, callerIp, status, blockReason }) {
  try {
    await query(
      `INSERT INTO treasury_transactions
         (type, to_address, amount_usd, tx_hash, reference, triggered_by, caller_ip, status, block_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [type, toAddress || null, amountUsd || null, txHash || null, reference || null,
       triggeredBy || null, callerIp || null, status, blockReason || null]
    );
  } catch (err) {
    logger.warn('[treasury] audit write failed', { err: err.message });
  }
}

async function _slackTreasuryAlert({ status, type, toAddress, amountUsd, txHash, blockReason, triggeredBy }) {
  try {
    const token = process.env.SLACK_BOT_TOKEN;
    const adminUserId = process.env.SLACK_ADMIN_DM_USER_ID;
    if (!token || !adminUserId) return;

    const dmRes = await fetch('https://slack.com/api/conversations.open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ users: adminUserId }),
      signal: AbortSignal.timeout(5000),
    });
    const { channel } = await dmRes.json();
    if (!channel?.id) return;

    const icon   = status === 'blocked' ? '🚫' : status === 'failed' ? '❌' : '💸';
    const title  = status === 'blocked' ? 'Treasury tx BLOCKED' : status === 'failed' ? 'Treasury tx FAILED' : 'Treasury tx sent';
    const color  = status === 'blocked' ? '#ff3b30' : status === 'failed' ? '#ff9500' : '#34c759';

    await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        channel: channel.id,
        text: `${icon} ${title}`,
        attachments: [{
          color,
          fields: [
            { title: 'Type',        value: type,                    short: true },
            { title: 'Amount',      value: `$${amountUsd || '?'}`,  short: true },
            { title: 'To',          value: toAddress || '—',        short: false },
            { title: 'Trigger',     value: triggeredBy || '—',      short: true },
            { title: 'Tx Hash',     value: txHash || '—',           short: false },
            blockReason ? { title: 'Blocked because', value: blockReason, short: false } : null,
          ].filter(Boolean),
        }],
      }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    logger.warn('[treasury] slack alert failed', { err: err.message });
  }
}

async function executeSplit(totalAmountUsd, checkoutPaymentId = null) {
  const outcome = { status: null, details: {} };

  if (!totalAmountUsd || totalAmountUsd <= 0) {
    throw new Error('executeSplit: invalid totalAmountUsd');
  }

  const carlosWalletId = process.env.PRIVY_SPLIT_CARLOS_WALLET_ID;
  if (!carlosWalletId) {
    throw new Error('executeSplit: PRIVY_SPLIT_CARLOS_WALLET_ID not configured');
  }

  const splits = _splitAddresses();
  // Recipients + percentages. Carlos keeps 35% (no outbound tx).
  const outbound = [
    { recipient: splits.moises,      pct: 0.35, label: 'moises' },
    { recipient: splits.treasury,    pct: 0.20, label: 'treasury' },
    { recipient: splits.reinversion, pct: 0.10, label: 'reinversion' },
  ];

  // Preflight: Carlos wallet must hold ≥65% of total for the 3 outbound legs.
  // Prevents the silent partial-split pattern from project_cofounder_split_owed_30d.md.
  const requiredUsd = Number((totalAmountUsd * 0.65).toFixed(6));
  let balanceUsd = null;
  try {
    balanceUsd = await _readCarlosUsdcBalance();
    outcome.details.carlosBalanceUsd = balanceUsd;
    outcome.details.requiredUsd = requiredUsd;
  } catch (err) {
    logger.warn('[privyCheckout] split preflight balance read failed', { err: err.message });
    outcome.details.preflightError = err.message;
  }

  if (balanceUsd !== null && balanceUsd + 1e-6 < requiredUsd) {
    outcome.status = 'insufficient_balance';
    logger.error('[privyCheckout] split preflight: insufficient USDC in Carlos wallet', {
      balanceUsd, requiredUsd, checkoutPaymentId,
    });
    void _slackTreasuryAlert({
      status: 'blocked', type: 'split:preflight',
      toAddress: splits.carlos || 'carlos', amountUsd: requiredUsd,
      blockReason: `insufficient USDC: have ${balanceUsd.toFixed(2)}, need ${requiredUsd.toFixed(2)}`,
      triggeredBy: 'auto_split',
    });
    await _persistSplitStatus(checkoutPaymentId, outcome);
    return [];
  }

  const { encodeFunctionData, parseUnits } = require('viem');
  const client = getTreasuryClient();

  const results = [];
  for (const leg of outbound) {
    const amountStr = (totalAmountUsd * leg.pct).toFixed(6);
    const amountWei = parseUnits(amountStr, USDC_DECIMALS);
    const data = encodeFunctionData({
      abi: USDC_TRANSFER_ABI,
      functionName: 'transfer',
      args: [leg.recipient, amountWei],
    });

    try {
      const resp = await client.walletApi.ethereum.sendTransaction({
        walletId: carlosWalletId,
        caip2: 'eip155:8453',
        transaction: {
          to: '0x' + USDC_ADDRESS_BASE.replace(/^0x/, ''),
          data,
          value: '0x0',
          chainId: 8453,
        },
      });
      results.push({ recipient: leg.recipient, label: leg.label, pct: leg.pct, hash: resp.hash });
      outcome.details[leg.label] = { hash: resp.hash, ok: true, amountUsd: Number(amountStr) };
      void _auditTreasuryTx({ type: 'split_leg', toAddress: leg.recipient, amountUsd: Number(amountStr), txHash: resp.hash, reference: `split:${leg.label}`, triggeredBy: 'auto_split', status: 'sent' });
      void _slackTreasuryAlert({ status: 'sent', type: `split:${leg.label}`, toAddress: leg.recipient, amountUsd: Number(amountStr), txHash: resp.hash, triggeredBy: 'auto_split' });
    } catch (err) {
      logger.error('[privyCheckout] split leg failed', {
        label: leg.label, recipient: leg.recipient, amountUsd: amountStr, err: err.message,
      });
      results.push({ recipient: leg.recipient, label: leg.label, pct: leg.pct, error: err.message });
      outcome.details[leg.label] = { ok: false, error: err.message, amountUsd: Number(amountStr) };
      void _auditTreasuryTx({ type: 'split_leg', toAddress: leg.recipient, amountUsd: Number(amountStr), reference: `split:${leg.label}`, triggeredBy: 'auto_split', status: 'failed', blockReason: err.message });
      void _slackTreasuryAlert({ status: 'failed', type: `split:${leg.label}`, toAddress: leg.recipient, amountUsd: Number(amountStr), blockReason: err.message, triggeredBy: 'auto_split' });
    }
  }

  const ok = results.filter(r => !r.error).length;
  outcome.status = ok === outbound.length ? 'succeeded_all'
                 : ok === 0              ? 'failed_all'
                                         : 'partial';
  await _persistSplitStatus(checkoutPaymentId, outcome);
  return results;
}

// ── Privy Earn integration ────────────────────────────────────────────────────
//
// Deposits USDC from a Privy server wallet into the configured earn vault
// (Gauntlet / Steakhouse on Morpho / Aave on Base).
//
// Requires env vars:
//   PRIVY_EARN_VAULT_ID  — vault ID from the Privy dashboard → Wallet
//                          infrastructure → Earn. Leave empty to disable.
//
// Uses the @privy-io/server-auth internal signing helper so the authorization
// key format (wallet-auth:…) is handled correctly — same key used by
// executeSplit above.

/**
 * Deposit USDC from a single Privy server wallet into the earn vault.
 *
 * @param {string} walletId — Privy wallet ID (PRIVY_SPLIT_*_WALLET_ID)
 * @param {number} amountUsd — amount in USD (= USDC, 1:1)
 * @param {string} label — descriptive label for logging
 */
async function _earnDeposit(walletId, amountUsd, label) {
  const appId    = process.env.PRIVY_TREASURY_APP_ID;
  const appSecret = process.env.PRIVY_TREASURY_APP_SECRET;
  const vaultId  = process.env.PRIVY_EARN_VAULT_ID;

  if (!appId || !appSecret || !vaultId) {
    throw new Error(`_earnDeposit(${label}): missing PRIVY_TREASURY_APP_ID/SECRET or PRIVY_EARN_VAULT_ID`);
  }

  // Amount in USDC token units (6 decimals), floored to avoid dust errors.
  const amountStr = String(Math.floor(amountUsd * 1e6));
  if (amountStr === '0') return; // nothing to deposit

  const path = `/api/v1/wallets/${walletId}/earn/ethereum/deposit`;
  const url  = `https://api.privy.io${path}`;
  const body = { vault_id: vaultId, amount: amountStr };

  const headers = {
    'Content-Type': 'application/json',
    'privy-app-id': appId,
    'Authorization': `Basic ${Buffer.from(`${appId}:${appSecret}`).toString('base64')}`,
  };

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`_earnDeposit(${label}) ${res.status}: ${errText.slice(0, 240)}`);
  }

  return res.json();
}

/**
 * Fire earn deposits for the treasury (20%) and reinversion (10%) legs.
 * Called ~15 s after on-ramp split so Base txs have time to confirm.
 * Silently returns if PRIVY_EARN_VAULT_ID is not configured.
 *
 * @param {number} totalAmountUsd
 */
async function _triggerEarnDeposits(totalAmountUsd) {
  if (!process.env.PRIVY_EARN_VAULT_ID) return;

  const legs = [
    {
      walletId: process.env.PRIVY_SPLIT_TREASURY_WALLET_ID,
      amountUsd: totalAmountUsd * 0.20,
      label: 'treasury',
    },
    {
      walletId: process.env.PRIVY_SPLIT_REINVERSION_WALLET_ID,
      amountUsd: totalAmountUsd * 0.10,
      label: 'reinversion',
    },
  ].filter(l => l.walletId);

  for (const leg of legs) {
    try {
      const result = await _earnDeposit(leg.walletId, leg.amountUsd, leg.label);
      logger.info('[privyCheckout] earn deposit submitted', {
        label: leg.label, amountUsd: leg.amountUsd, walletId: leg.walletId,
        txHash: result?.transaction_hash,
      });
    } catch (err) {
      logger.warn('[privyCheckout] earn deposit failed — USDC stays in wallet (deposit manually)', {
        label: leg.label, amountUsd: leg.amountUsd, err: err.message,
      });
    }
  }
}

/**
 * Send USDC from Carlos's treasury split wallet to an arbitrary address.
 * Used by downstream services (e.g. Bridge fiat payout) to move USDC
 * before an external provider converts it to fiat.
 *
 * @param {{ toAddress: string, amountUsd: number, reference: string }} opts
 * @returns {Promise<{ hash: string }>}
 */
/**
 * Send USDC from the Carlos server wallet to an arbitrary address.
 *
 * Guards (all throw/block before any on-chain call):
 *   1. TREASURY_TRANSFERS_ENABLED=true  — global kill-switch
 *   2. Recipient whitelist — must be a split wallet OR TREASURY_EXTRA_ALLOWED_RECIPIENTS
 *      OR the sweep address (0x2f4e6b…) with a matching callerIp
 *   3. TREASURY_MAX_TX_USD per-tx ceiling (default 2000)
 *   4. TREASURY_DAILY_LIMIT_USD Redis rolling cap (default 10000)
 *   5. Non-whitelisted addresses require CREATOR_PAYOUT_ENABLED=true
 *
 * Every attempt — including blocked ones — is written to treasury_transactions
 * and sent as a Slack DM to Santino.
 *
 * @param {{ toAddress: string, amountUsd: number, reference: string, triggeredBy?: string, callerIp?: string }} opts
 */
async function sendTreasuryUsdcTransfer({ toAddress, amountUsd, reference, triggeredBy = 'unknown', callerIp = null }) {
  if (!toAddress || !amountUsd || amountUsd <= 0) {
    throw new Error('sendTreasuryUsdcTransfer: invalid args');
  }

  const dest = toAddress.toLowerCase();
  const audit = (status, extra = {}) => {
    void _auditTreasuryTx({ type: 'transfer', toAddress: dest, amountUsd, reference, triggeredBy, callerIp, status, ...extra });
    void _slackTreasuryAlert({ status, type: 'transfer', toAddress: dest, amountUsd, triggeredBy, ...extra });
  };

  // ── Guard 1: global kill-switch ──────────────────────────────────────────
  if (process.env.TREASURY_TRANSFERS_ENABLED !== 'true') {
    audit('blocked', { blockReason: 'TREASURY_TRANSFERS_ENABLED not set' });
    throw new Error('sendTreasuryUsdcTransfer: TREASURY_TRANSFERS_ENABLED is not true');
  }

  // ── Guard 2: recipient whitelist + IP restriction ────────────────────────
  const allowed = _allowedRecipients();
  const isSweepAddress = dest === SWEEP_ADDRESS;
  const isWhitelisted  = allowed.has(dest);

  if (isSweepAddress) {
    const allowedIps = _sweepAllowedIps();
    if (allowedIps.length === 0) {
      audit('blocked', { blockReason: 'TREASURY_SWEEP_ALLOWED_IPS not configured' });
      throw new Error('sendTreasuryUsdcTransfer: TREASURY_SWEEP_ALLOWED_IPS not configured');
    }
    if (!callerIp || !allowedIps.includes(callerIp)) {
      audit('blocked', { blockReason: `IP ${callerIp} not in TREASURY_SWEEP_ALLOWED_IPS` });
      throw new Error(`sendTreasuryUsdcTransfer: caller IP ${callerIp} not authorized for sweep address`);
    }
  } else if (!isWhitelisted) {
    if (process.env.CREATOR_PAYOUT_ENABLED !== 'true') {
      audit('blocked', { blockReason: `${dest} not whitelisted and CREATOR_PAYOUT_ENABLED not true` });
      throw new Error(`sendTreasuryUsdcTransfer: ${dest} not in allowed recipients`);
    }
  }

  // ── Guard 3: per-tx amount cap ───────────────────────────────────────────
  const maxTx = Number(process.env.TREASURY_MAX_TX_USD || 2000);
  if (amountUsd > maxTx) {
    audit('blocked', { blockReason: `amount $${amountUsd} exceeds TREASURY_MAX_TX_USD $${maxTx}` });
    throw new Error(`sendTreasuryUsdcTransfer: amount $${amountUsd} exceeds cap $${maxTx}`);
  }

  // ── Guard 4: daily rolling cap via Redis ─────────────────────────────────
  const maxDaily = Number(process.env.TREASURY_DAILY_LIMIT_USD || 10000);
  const dailyKey = `treasury:daily:${new Date().toISOString().slice(0, 10)}`;
  try {
    const { cache } = require('../config/redis');
    const current = Number(await cache.get(dailyKey) || 0);
    if (current + amountUsd > maxDaily) {
      audit('blocked', { blockReason: `daily total $${current + amountUsd} would exceed TREASURY_DAILY_LIMIT_USD $${maxDaily}` });
      throw new Error(`sendTreasuryUsdcTransfer: daily limit $${maxDaily} would be exceeded`);
    }
    await cache.set(dailyKey, String(current + amountUsd), 'EX', 90000); // ~25h TTL
  } catch (err) {
    if (err.message.includes('daily limit')) throw err;
    logger.warn('[treasury] Redis daily-cap check failed — proceeding', { err: err.message });
  }

  // ── Execute ───────────────────────────────────────────────────────────────
  const carlosWalletId = process.env.PRIVY_SPLIT_CARLOS_WALLET_ID;
  if (!carlosWalletId) throw new Error('sendTreasuryUsdcTransfer: PRIVY_SPLIT_CARLOS_WALLET_ID not set');

  const { encodeFunctionData, parseUnits } = require('viem');
  const amountStr = amountUsd.toFixed(6);
  const amountWei = parseUnits(amountStr, USDC_DECIMALS);
  const data = encodeFunctionData({
    abi: USDC_TRANSFER_ABI,
    functionName: 'transfer',
    args: [dest, amountWei],
  });

  const client = getTreasuryClient();
  let resp;
  try {
    resp = await client.walletApi.ethereum.sendTransaction({
      walletId: carlosWalletId,
      caip2: 'eip155:8453',
      transaction: { to: '0x' + USDC_ADDRESS_BASE.replace(/^0x/, ''), data, value: '0x0', chainId: 8453 },
    });
  } catch (err) {
    audit('failed', { blockReason: err.message });
    throw err;
  }

  logger.info('[privyCheckout] treasury USDC transfer sent', { toAddress: dest, amountUsd, reference, hash: resp.hash });
  audit('sent', { txHash: resp.hash });

  return { hash: resp.hash };
}

/**
 * Link confirmed-but-unlinked checkout payments (pnptv_user_id IS NULL) whose
 * buyer_email matches this user, then fulfil them. Only `confirmed` rows are
 * claimable: `pending` rows carry no proof of payment.
 *
 * Called fire-and-forget after every successful login / registration / email
 * change, and from POST /api/checkout/claim.
 *
 * @param {string} pnptvUserId
 * @param {string|null} email
 */
async function claimPendingCheckoutPayments(pnptvUserId, email) {
  const result = { claimed: [], skipped: 0, reason: null };
  if (!pnptvUserId || !email || !/.+@.+\..+/.test(email)) {
    result.reason = 'invalid_args';
    return result;
  }
  const emailLc = email.toLowerCase().trim();

  try {
    // Identity gate: the user's stored email must match the claim email AND
    // be verified. Blocks a stranger who signs up with a victim's email from
    // claiming their payment.
    const { rows: ownerRows } = await query(
      `SELECT lower(email) AS email_lc, COALESCE(email_verified, false) AS email_verified
         FROM users WHERE id = $1`,
      [String(pnptvUserId)]
    );
    const owner = ownerRows[0];
    if (!owner) {
      result.reason = 'user_not_found';
      return result;
    }
    if (owner.email_lc !== emailLc) {
      logger.info('[privyCheckout] claim gated: email mismatch', { pnptvUserId });
      result.reason = 'email_mismatch';
      return result;
    }
    if (!owner.email_verified) {
      logger.info('[privyCheckout] claim gated: email not verified', { pnptvUserId });
      result.reason = 'email_unverified';
      return result;
    }

    const { rows: unclaimed } = await query(
      `SELECT id, plan_id, amount_usd
         FROM checkout_payments
        WHERE pnptv_user_id IS NULL
          AND status = 'confirmed'
          AND lower(buyer_email) = $1
          AND created_at > NOW() - INTERVAL '90 days'
        LIMIT 10`,
      [emailLc]
    );

    for (const payment of unclaimed) {
      try {
        // Optimistic lock so a concurrent login cannot double-claim.
        const { rowCount } = await query(
          `UPDATE checkout_payments SET pnptv_user_id = $1 WHERE id = $2 AND pnptv_user_id IS NULL`,
          [String(pnptvUserId), payment.id]
        );
        if (rowCount === 0) { result.skipped += 1; continue; }

        await fulfillCheckoutPayment(payment.id);
        result.claimed.push({
          id: payment.id, planId: payment.plan_id, amountUsd: payment.amount_usd,
        });
        logger.info('[privyCheckout] checkout payment auto-claimed', {
          checkoutPaymentId: payment.id, planId: payment.plan_id, amountUsd: payment.amount_usd, pnptvUserId,
        });
      } catch (innerErr) {
        // Release the link so a later login can retry.
        await query(
          `UPDATE checkout_payments SET pnptv_user_id = NULL
            WHERE id = $1 AND pnptv_user_id = $2 AND fulfilled_at IS NULL`,
          [payment.id, String(pnptvUserId)]
        ).catch(() => {});
        logger.warn('[privyCheckout] claimPendingCheckoutPayments inner error', {
          paymentId: payment.id, err: innerErr.message,
        });
        result.skipped += 1;
      }
    }
  } catch (err) {
    logger.warn('[privyCheckout] claimPendingCheckoutPayments failed', { err: err.message });
    result.reason = 'error';
  }
  return result;
}

/**
 * Fetch the email linked to a Privy CHECKOUT-app user.
 * Used as a server-side fallback when the frontend omits email in /api/checkout/verify.
 * Returns lowercase trimmed email or null if unavailable / API error.
 */
async function getCheckoutUserEmail(privyUserId) {
  try {
    const client = getCheckoutClient();
    const privyUser = await client.getUserById(privyUserId);
    const accounts = privyUser?.linkedAccounts || privyUser?.linked_accounts || [];
    const emailAccount = accounts.find(a => a.type === 'email');
    return emailAccount?.address ? emailAccount.address.toLowerCase().trim() : null;
  } catch (err) {
    logger.warn('[privyCheckout] getCheckoutUserEmail failed', { privyUserId, err: err.message });
    return null;
  }
}

module.exports = {
  getCheckoutClient,
  getCheckoutSandboxClient,
  getCheckoutUserEmail,
  verifyCheckoutPayment,
  createPendingCheckoutPayment,
  fulfillCheckoutPayment,
  claimPendingCheckoutPayments,
  executeSplit,
  sendTreasuryUsdcTransfer,
  finalizeConfirmedPayment,
  _grantEntitlements,
  _invalidateUserCache,
  _getCheckoutUserWallets,
  _sweepEmbeddedWalletToCarlos,
};
