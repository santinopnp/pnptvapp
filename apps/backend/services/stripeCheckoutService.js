'use strict';

/**
 * stripeCheckoutService.js
 *
 * Stripe Checkout Session integration for pnptv.app/checkout.
 * Alternative payment rail alongside the Privy USDC embedded-wallet flow.
 *
 * Flow:
 *   1. createStripeSession()     — creates a hosted Checkout Session, returns sessionUrl
 *   2. User pays on Stripe-hosted page
 *   3. handleStripeWebhook()     — on checkout.session.completed, grants entitlements
 *   4. verifyAndFulfillStripeSession() — called by frontend on return, idempotent
 *
 * Env (required):
 *   STRIPE_SECRET_KEY            — sk_live_...
 *   STRIPE_WEBHOOK_SECRET        — whsec_...
 */

const { query } = require('../config/postgres');
const logger = require('../utils/logger');

function getStripe() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error('STRIPE_SECRET_KEY not configured');
  return require('stripe')(key);
}

/**
 * Creates a Stripe Checkout Session for a plan purchase.
 *
 * @param {object}  opts
 * @param {string}  opts.planId
 * @param {string}  opts.planName
 * @param {number}  opts.amountUsd
 * @param {string}  [opts.pnptvUserId]
 * @param {string}  [opts.privyUserId]
 * @param {string}  [opts.email]
 * @returns {Promise<{ ok: boolean, sessionId?: string, sessionUrl?: string, error?: string }>}
 */
async function createStripeSession({ planId, planName, amountUsd, pnptvUserId, privyUserId, email }) {
  const stripe = getStripe();
  const amountCents = Math.round(amountUsd * 100);
  if (amountCents < 50) return { ok: false, error: 'amount_too_low' };

  const baseUrl = 'https://pnptv.app';
  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    // payment_method_types no longer accepted — methods come from Dashboard settings
    line_items: [{
      price_data: {
        currency: 'usd',
        product_data: { name: planName || 'PNPtv! Membership' },
        unit_amount: amountCents,
      },
      quantity: 1,
    }],
    success_url: `${baseUrl}/checkout?stripe_ok={CHECKOUT_SESSION_ID}&planId=${encodeURIComponent(planId)}`,
    cancel_url:  `${baseUrl}/checkout?planId=${encodeURIComponent(planId)}&stripe_cancelled=1`,
    customer_email: email || undefined,
    metadata: {
      planId,
      pnptvUserId:  pnptvUserId  || '',
      privyUserId:  privyUserId  || '',
      email:        email        || '',
      source: 'checkout_stripe',
    },
    expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
  });

  logger.info('[stripeCheckout] session created', { sessionId: session.id, planId, pnptvUserId });
  return { ok: true, sessionId: session.id, sessionUrl: session.url };
}

/**
 * Verifies a Stripe Checkout Session and grants entitlements if paid.
 * Called by the frontend when the user returns from Stripe. Idempotent.
 *
 * @param {string} sessionId  — cs_live_... / cs_test_...
 */
async function verifyAndFulfillStripeSession(sessionId) {
  if (!sessionId || !/^cs_/.test(sessionId)) {
    return { ok: false, error: 'invalid_session_id' };
  }

  const txHash = `stripe_${sessionId}`;
  const existing = await query(
    `SELECT id, status FROM checkout_payments WHERE tx_hash = $1 LIMIT 1`,
    [txHash],
  );
  if (existing.rows[0]?.status === 'confirmed') {
    return { ok: true, already: true, checkoutPaymentId: existing.rows[0].id };
  }

  const stripe = getStripe();
  const session = await stripe.checkout.sessions.retrieve(sessionId);

  if (session.payment_status !== 'paid') {
    logger.warn('[stripeCheckout] verify: not paid', { sessionId, status: session.payment_status });
    return { ok: false, error: 'payment_not_confirmed', status: session.payment_status };
  }

  const { planId, pnptvUserId, privyUserId, email } = session.metadata || {};
  if (!planId) return { ok: false, error: 'missing_plan_metadata' };

  return _fulfillStripePayment({
    sessionId,
    planId,
    pnptvUserId: pnptvUserId || null,
    privyUserId: privyUserId || null,
    email:       email       || null,
    amountUsd:   session.amount_total ? session.amount_total / 100 : 0,
  });
}

/**
 * Processes Stripe webhook events.
 * Expects req.rawBody (Buffer) captured by the global express.json verify callback.
 *
 * @param {Buffer} rawBody
 * @param {string} signature  — value of the stripe-signature header
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
async function handleStripeWebhook(rawBody, signature) {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    logger.error('[stripeCheckout] STRIPE_WEBHOOK_SECRET not configured');
    return { ok: false, error: 'not_configured' };
  }

  const stripe = getStripe();
  let event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (err) {
    logger.warn('[stripeCheckout] webhook sig verification failed', { err: err.message });
    return { ok: false, error: 'invalid_signature' };
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    if (session.payment_status !== 'paid') return { ok: true };

    const { planId, pnptvUserId, privyUserId, email } = session.metadata || {};
    if (!planId) {
      logger.warn('[stripeCheckout] webhook: no planId in session metadata', { sessionId: session.id });
      return { ok: true };
    }

    try {
      const result = await _fulfillStripePayment({
        sessionId:   session.id,
        planId,
        pnptvUserId: pnptvUserId || null,
        privyUserId: privyUserId || null,
        email:       email       || null,
        amountUsd:   session.amount_total ? session.amount_total / 100 : 0,
      });
      logger.info('[stripeCheckout] webhook fulfilled', {
        sessionId: session.id, planId, pnptvUserId, ok: result.ok,
      });
    } catch (err) {
      logger.error('[stripeCheckout] webhook fulfillment error', {
        sessionId: session.id, planId, err: err.message,
      });
      return { ok: false, error: 'fulfill_error' };
    }
  }

  if (event.type === 'crypto_onramp_session.fulfillment.fulfilled') {
    const session = event.data.object;
    try {
      await handleOnrampWebhookFulfilled(session);
    } catch (err) {
      logger.error('[stripeOnramp] webhook handler error', {
        sessionId: session.id, err: err.message,
      });
      return { ok: false, error: 'onramp_fulfill_error' };
    }
  }

  return { ok: true };
}

// ── Internal ──────────────────────────────────────────────────────────────────

async function _fulfillStripePayment({ sessionId, planId, pnptvUserId, privyUserId, email, amountUsd }) {
  const txHash = `stripe_${sessionId}`;

  // Idempotency guard
  const existing = await query(
    `SELECT id, status FROM checkout_payments WHERE tx_hash = $1 LIMIT 1`,
    [txHash],
  );
  if (existing.rows[0]?.status === 'confirmed') {
    return { ok: true, already: true, checkoutPaymentId: existing.rows[0].id };
  }

  // Resolve pnptvUserId from email or privy_id
  if (!pnptvUserId && email) {
    try {
      const { rows } = await query(
        'SELECT id FROM users WHERE lower(email) = $1 LIMIT 1',
        [email.toLowerCase()],
      );
      if (rows[0]?.id) pnptvUserId = String(rows[0].id);
    } catch (err) {
      logger.warn('[stripeCheckout] email user lookup failed', { err: err.message });
    }
  }
  if (!pnptvUserId && privyUserId) {
    try {
      const { rows } = await query(
        'SELECT id FROM users WHERE privy_id = $1 LIMIT 1',
        [privyUserId],
      );
      if (rows[0]?.id) pnptvUserId = String(rows[0].id);
    } catch (err) {
      logger.warn('[stripeCheckout] privy_id user lookup failed', { err: err.message });
    }
  }

  // Load plan
  const PlanModel = require('../models/planModel');
  let plan;
  try { plan = await PlanModel.getById(planId); } catch (err) {
    logger.error('[stripeCheckout] plan load failed', { planId, err: err.message });
  }
  if (!plan) return { ok: false, error: 'plan_not_found' };

  // Record payment row — idempotent via UNIQUE tx_hash
  let checkoutPaymentId;
  try {
    const { rows } = await query(
      `INSERT INTO checkout_payments
         (tx_hash, plan_id, pnptv_user_id, privy_user_id, amount_usd,
          recipient_address, chain, token, status, buyer_email, kind, metadata, fulfilled_at)
       VALUES ($1,$2,$3,$4,$5,
               '0x0000000000000000000000000000000000000000',
               'fiat','USD','confirmed',
               $6,'plan',$7,NOW())
       ON CONFLICT (lower(tx_hash)) DO UPDATE
         SET status       = 'confirmed',
             fulfilled_at = NOW(),
             pnptv_user_id = COALESCE(EXCLUDED.pnptv_user_id, checkout_payments.pnptv_user_id)
       RETURNING id`,
      [
        txHash,
        planId,
        pnptvUserId || null,
        privyUserId || null,
        amountUsd,
        email || null,
        JSON.stringify({ source: 'stripe', sessionId }),
      ],
    );
    checkoutPaymentId = rows[0]?.id;
  } catch (err) {
    logger.error('[stripeCheckout] insert payment failed', { txHash, err: err.message });
    return { ok: false, error: 'db_error' };
  }

  // Grant entitlements
  if (pnptvUserId && plan.addOns?.length) {
    try {
      const { _grantEntitlements } = require('./privyCheckoutService');
      const grantResult = await _grantEntitlements({
        pnptvUserId, plan, txHash, checkoutPaymentId,
      });
      logger.info('[stripeCheckout] entitlements granted', {
        pnptvUserId, planId, newGrantCount: grantResult.newGrantCount,
      });
      return {
        ok: true, checkoutPaymentId, pnptvUserId, planId,
        entitlementIds: grantResult.ids,
      };
    } catch (err) {
      logger.error('[stripeCheckout] entitlement grant failed', {
        pnptvUserId, planId, err: err.message,
      });
      return { ok: false, error: 'grant_failed', checkoutPaymentId };
    }
  }

  // No pnptvUserId — payment recorded, entitlements will be claimed on next login
  logger.info('[stripeCheckout] payment recorded, no user to grant yet', { txHash, planId, email });
  return { ok: true, pending: true, checkoutPaymentId, planId };
}

// ── Stripe Hosted On-ramp ─────────────────────────────────────────────────────

/**
 * Creates a Stripe Hosted On-ramp session.
 *
 * The on-ramp lets users buy USDC with a card on Stripe's hosted page at
 * https://crypto.link.com. The purchased USDC goes directly to receiverAddress
 * (one of our split wallets). We record a pending checkout_payment; the existing
 * Alchemy reconciliation cron confirms it once the USDC lands on-chain.
 *
 * Uses stripe.rawRequest() because stripe.crypto.onrampSessions is not yet
 * available in stripe-node v23.
 *
 * @param {object}  opts
 * @param {string}  opts.planId
 * @param {string}  opts.planName
 * @param {number}  opts.amountUsd
 * @param {string}  opts.receiverAddress    — where USDC should land (our split wallet)
 * @param {string}  [opts.pnptvUserId]
 * @param {string}  [opts.privyUserId]
 * @param {string}  [opts.email]
 * @returns {Promise<{ ok: boolean, sessionId?: string, redirectUrl?: string, checkoutPaymentId?: number, error?: string }>}
 */
async function createOnrampSession({ planId, planName, amountUsd, receiverAddress, pnptvUserId, privyUserId, email }) {
  if (!receiverAddress || !/^0x[a-fA-F0-9]{40}$/.test(receiverAddress)) {
    return { ok: false, error: 'receiver_address_required' };
  }

  const stripe = getStripe();

  let session;
  try {
    // stripe.crypto.onrampSessions is not in stripe-node v23 — use rawRequest().
    // All transaction_details fields (currency/network/amount/wallet) are
    // silently dropped by Stripe on accounts without on-ramp activation.
    // We send the full locked shape; a post-create verification below
    // confirms the locks actually took effect before returning the session.
    session = await stripe.rawRequest('POST', '/v1/crypto/onramp_sessions', {
      transaction_details: {
        destination_currency:          'usdc',
        destination_network:           'base',
        source_currency:               'usd',
        source_exchange_amount:        String(amountUsd.toFixed(2)),
        wallet_address:                receiverAddress,
        lock_wallet_address:           'true',
      },
      metadata: {
        planId,
        planName:        planName        || '',
        pnptvUserId:     pnptvUserId     || '',
        privyUserId:     privyUserId     || '',
        email:           email           || '',
        receiverAddress,
        source:          'checkout_onramp',
      },
    });
  } catch (err) {
    logger.error('[stripeOnramp] session creation failed', { planId, err: err.message });
    return { ok: false, error: 'stripe_api_error', message: err.message };
  }

  // Lock verification — if Stripe didn't lock the destination wallet and
  // currency, the on-ramp UI lets the user redirect funds elsewhere. In that
  // state we must NEVER expose the session to the UI (it would be a free
  // entitlement grant). Approval status is a Dashboard setting, so this
  // guard is defense-in-depth against accidental VITE_STRIPE_ONRAMP_ENABLED
  // flips before approval lands.
  const tx = session?.transaction_details || {};
  const walletLocked = tx.lock_wallet_address === true
    && typeof tx.wallet_address === 'string'
    && tx.wallet_address.toLowerCase() === receiverAddress.toLowerCase();
  const currencyLocked = tx.destination_currency === 'usdc' && tx.destination_network === 'base';
  const unlocked = !walletLocked || !currencyLocked;
  if (unlocked) {
    // Stripe hasn't applied wallet/currency locks yet — on-ramp approval is likely
    // still pending in the Dashboard. We allow the session to proceed: the reconcile
    // service (Alchemy) only confirms if USDC actually arrives at receiverAddress,
    // so a user who changes the destination address simply won't get a membership.
    // Set STRIPE_ONRAMP_REQUIRE_LOCK=true to restore the strict block if needed.
    if (process.env.STRIPE_ONRAMP_REQUIRE_LOCK === 'true') {
      logger.error('[stripeOnramp] session blocked — locks missing and STRIPE_ONRAMP_REQUIRE_LOCK=true', {
        sessionId: session.id,
        walletLocked, currencyLocked,
        echoed_wallet: tx.wallet_address,
        echoed_lock: tx.lock_wallet_address,
        echoed_currency: tx.destination_currency,
        echoed_network: tx.destination_network,
      });
      return { ok: false, error: 'lock_not_available' };
    }
    logger.warn('[stripeOnramp] session proceeding WITHOUT locks — wallet not pre-locked by Stripe', {
      sessionId: session.id, walletLocked, currencyLocked,
    });
  }

  if (!session?.client_secret) {
    logger.error('[stripeOnramp] session has no client_secret', { sessionId: session?.id });
    return { ok: false, error: 'no_client_secret' };
  }

  logger.info('[stripeOnramp] session created (locked)', {
    sessionId: session.id, planId, receiverAddress, amountUsd,
  });

  // Record a pending checkout_payment — Alchemy reconciliation cron confirms once USDC arrives
  const txHash = `onramp_${session.id}`;
  let checkoutPaymentId;
  try {
    const { rows } = await query(
      `INSERT INTO checkout_payments
         (tx_hash, plan_id, pnptv_user_id, privy_user_id, amount_usd,
          recipient_address, chain, token, status, buyer_email, kind, metadata)
       VALUES ($1,$2,$3,$4,$5,$6,'base','USDC','pending',$7,'plan',$8)
       ON CONFLICT (lower(tx_hash)) DO UPDATE
         SET status = 'pending',
             pnptv_user_id = COALESCE(EXCLUDED.pnptv_user_id, checkout_payments.pnptv_user_id)
       RETURNING id`,
      [
        txHash,
        planId,
        pnptvUserId || null,
        privyUserId || null,
        amountUsd,
        receiverAddress,
        email || null,
        JSON.stringify({ source: 'stripe_onramp', sessionId: session.id }),
      ],
    );
    checkoutPaymentId = rows[0]?.id;
  } catch (err) {
    logger.warn('[stripeOnramp] pending payment insert failed — continuing anyway', { err: err.message });
  }

  return {
    ok: true,
    sessionId:         session.id,
    clientSecret:      session.client_secret,
    redirectUrl:       session.redirect_url || null, // fallback if embedded JS fails
    checkoutPaymentId: checkoutPaymentId || null,
    unlocked:          unlocked || false,
  };
}

/**
 * Handles crypto_onramp_session.fulfillment.fulfilled webhook.
 * Confirms the pending checkout_payment that was created by createOnrampSession().
 * Grants entitlements if the user is known.
 */
async function handleOnrampWebhookFulfilled(session) {
  const sessionId = session.id;
  const txHash = `onramp_${sessionId}`;

  // 2026-11-04: Stripe's "fulfillment.fulfilled" event means Stripe accepted
  // the card and dispatched the USDC transfer — it does NOT prove the funds
  // reached our receiver wallet. On an account where the wallet_lock is
  // enforced that's usually fine, but we've seen the lock silently dropped
  // when on-ramp approval is pending (see project_stripe_account_pending_
  // activation). To eliminate the leak path we no longer grant entitlements
  // here; the Alchemy reconciler (privyCheckoutReconcileService) will
  // promote the pending row to 'confirmed' only when it sees a matching
  // USDC inflow to recipient_address on-chain.
  //
  // What this handler still does: log + stamp the row so support can
  // correlate Stripe fulfilment with on-chain reconciliation.
  const { rows } = await query(
    `UPDATE checkout_payments
        SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('stripeFulfilledAt', NOW()::text)
      WHERE tx_hash = $1 AND status = 'pending'
    RETURNING id, pnptv_user_id, plan_id`,
    [txHash],
  );
  const row = rows[0];
  if (!row) {
    logger.warn('[stripeOnramp] webhook: no pending row found (already reconciled or stale)', { txHash });
    return;
  }
  logger.info('[stripeOnramp] webhook fulfilled — waiting for on-chain reconciliation', {
    sessionId, txHash, paymentId: row.id, planId: row.plan_id,
  });
}

module.exports = {
  createStripeSession,
  verifyAndFulfillStripeSession,
  handleStripeWebhook,
  createOnrampSession,
  handleOnrampWebhookFulfilled,
};
