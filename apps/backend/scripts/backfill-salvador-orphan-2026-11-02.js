'use strict';

/**
 * One-shot backfill for Salvador (chavojisa / 2af8e584-9306-4df5-a198-4f4cb6809a95).
 *
 * Paid 9.47 USDC on Base via on-ramp on 2026-10-22 06:05 UTC — tx was confirmed
 * on-chain to the Carlos split wallet but never produced a checkout_payments
 * row (frontend /verify callback never fired). The orphan sweep's 48h lookback
 * can no longer catch it 11 days later.
 *
 * Actions:
 *   1. Insert the missing checkout_payments row (status=confirmed).
 *   2. Grant pnp-member for 30 days from NOW — user already lost ~11 days.
 *   3. Send a Spanish confirmation email + BCC support@pnptv.app.
 */

const path = require('path');
const { query } = require(path.join(__dirname, '..', 'config', 'postgres'));
const svc = require(path.join(__dirname, '..', 'services', 'privyCheckoutService'));
const PlanModel = require(path.join(__dirname, '..', 'models', 'planModel'));
const emailSvc = require(path.join(__dirname, '..', 'services', 'emailservice'));

const TX_HASH    = '0x1bd50ef8a3e123bd7f531928430c8d54b327687c29961a9ab69af7db512d685e';
const USER_ID    = '2af8e584-9306-4df5-a198-4f4cb6809a95';
const PLAN_ID    = 'member_monthly';
const AMOUNT_USD = 9.47;
const RECIPIENT  = (process.env.PRIVY_SPLIT_CARLOS_ADDRESS || '').toLowerCase();
const EMAIL      = 'salvador@xuni.mx';

async function main() {
  if (!RECIPIENT) throw new Error('PRIVY_SPLIT_CARLOS_ADDRESS missing');

  // 1) Insert checkout_payments row (idempotent via unique tx_hash index).
  const ins = await query(
    `INSERT INTO checkout_payments
       (tx_hash, plan_id, pnptv_user_id, privy_user_id, amount_usd,
        recipient_address, chain, token, status, created_at, buyer_email)
     VALUES ($1,$2,$3,NULL,$4,$5,'base','USDC','confirmed',
             '2026-10-22 06:05:00+00',$6)
     ON CONFLICT ((lower(tx_hash::text))) DO NOTHING
     RETURNING id`,
    [TX_HASH, PLAN_ID, USER_ID, AMOUNT_USD, RECIPIENT, EMAIL]
  );
  const paymentId = ins.rows[0]?.id || (await query(`SELECT id FROM checkout_payments WHERE lower(tx_hash)=lower($1) LIMIT 1`, [TX_HASH])).rows[0]?.id;
  console.log('checkout_payment id =', paymentId);
  if (!paymentId) throw new Error('insert failed and no row found');

  // 2) Grant entitlements. ON CONFLICT uses GREATEST(expires_at, NOW()) +
  //    30d — since trial expired yesterday, result is NOW()+30d.
  const plan = await PlanModel.getById(PLAN_ID);
  if (!plan) throw new Error('plan not loaded');
  const grant = await svc._grantEntitlements({
    pnptvUserId: USER_ID,
    plan,
    txHash: TX_HASH,
    checkoutPaymentId: paymentId,
  });
  await svc._invalidateUserCache(USER_ID);
  console.log('grant ids=', JSON.stringify(grant.ids), 'newCount=', grant.newGrantCount);

  // 3) Email in Spanish.
  const html = `<p>Hola Salvador,</p>
<p>Perdoná la demora — tu pago ya se confirmó y tu acceso al <strong>PNP Stans Basic Plan</strong> está activo por 30 días a partir de hoy.</p>
<p>Entrá cuando quieras: <a href="https://pnptv.app">https://pnptv.app</a></p>
<p>Gracias por estar.</p>
<p>— PNPtv</p>`;
  const res = await emailSvc.send({
    to: EMAIL,
    subject: 'Tu acceso en PNPtv ya está activo',
    html,
    text: html.replace(/<[^>]+>/g, ''),
    bcc: 'support@pnptv.app',
  });
  console.log('email →', res.mode || 'sent', res.messageId || '-');

  process.exit(0);
}

main().catch(e => { console.error('fatal:', e.message); process.exit(1); });
