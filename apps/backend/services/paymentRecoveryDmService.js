'use strict';

/**
 * paymentRecoveryDmService.js
 *
 * Every 15 min a cron sweep scans for checkout_payments that have been
 * pending for 30 min–24 h and sends an offline-payment-recovery pack to
 * the buyer:
 *   • In-platform DM from @SantinoFurioso with Remitly instructions
 *   • Email (buyer_email) with the same copy
 *   • Row in remitly_recovery_log for audit / later split reconciliation
 *
 * One pack per pnptv_user_id per 24 h (dedup by join on recovery log)
 * and one pack per checkout_payment_id ever (unique constraint).
 */

const { query } = require('../config/postgres');
const logger = require('../utils/logger');
const emailService = require('./emailservice');

const SENDER_ID        = '8599671840';            // @SantinoFurioso
const THRESHOLD_MIN    = 30;
const MAX_LOOKBACK_HRS = 24;
const USER_DEDUP_HRS   = 24;
const MAX_PER_RUN      = 100;
const BROADCAST_ID     = 'remitly-recovery-2026-11-12';

const REMITLY_ACCT     = '3028573797';
const REMITLY_BENE     = 'Carlos Jimenez';
const REMITLY_URL      = 'https://remitly.com';

function _buildCopy(lang, amount, planLabel) {
  const amt = `$${Number(amount).toFixed(2)}`;
  if (lang === 'es') {
    return `Hola — vi que iniciaste tu pago de ${amt} por ${planLabel} y no se completó.

Si tu tarjeta tuvo problemas, puedes pagar por Remitly:

1. Abre ${REMITLY_URL}
2. Enviar a Colombia · método: Breve
3. Cuenta: ${REMITLY_ACCT} (${REMITLY_BENE})
4. Monto: ${amt} USD

Cuando lo envíes, mándame por aquí una captura y te activo PRIME al toque 🤝

— Santino`;
  }
  return `Hey — I noticed you started your ${amt} payment for ${planLabel} and it didn't go through.

If your card had issues, you can pay via Remitly instead:

1. Open ${REMITLY_URL}
2. Send to Colombia · method: Breve
3. Account: ${REMITLY_ACCT} (${REMITLY_BENE})
4. Amount: ${amt} USD

When you send it, DM me here with a screenshot and I'll activate your PRIME right away 🤝

— Santino`;
}

async function _candidates() {
  // DISTINCT ON picks the newest pending row per user, which is the most likely
  // intent signal. Excludes Santino (SENDER_ID) and anyone we've DM'd for
  // recovery in the last USER_DEDUP_HRS.
  const sql = `
    SELECT DISTINCT ON (cp.pnptv_user_id)
           cp.id        AS payment_id,
           cp.pnptv_user_id,
           cp.buyer_email,
           cp.amount_usd,
           cp.plan_id,
           COALESCE(p.display_name, p.name, cp.plan_id) AS plan_label,
           COALESCE(u.language, 'en') AS language
      FROM checkout_payments cp
      LEFT JOIN plans p ON p.id = cp.plan_id
      LEFT JOIN users u ON u.id = cp.pnptv_user_id
     WHERE cp.status = 'pending'
       AND cp.pnptv_user_id IS NOT NULL
       AND cp.pnptv_user_id != $1
       AND cp.created_at < NOW() - INTERVAL '${THRESHOLD_MIN} minutes'
       AND cp.created_at > NOW() - (INTERVAL '1 hour' * ${MAX_LOOKBACK_HRS})
       AND NOT EXISTS (
         SELECT 1 FROM remitly_recovery_log r
          WHERE r.checkout_payment_id = cp.id
       )
       AND cp.pnptv_user_id NOT IN (
         SELECT r.pnptv_user_id
           FROM remitly_recovery_log r
          WHERE r.dm_sent_at > NOW() - (INTERVAL '1 hour' * ${USER_DEDUP_HRS})
       )
     ORDER BY cp.pnptv_user_id, cp.created_at DESC
     LIMIT ${MAX_PER_RUN}
  `;
  const { rows } = await query(sql, [SENDER_ID]);
  return rows;
}

async function _sendDm(recipientId, content) {
  const meta = JSON.stringify({ broadcastId: BROADCAST_ID });
  const { rows: [dm] } = await query(`
    INSERT INTO direct_messages (sender_id, recipient_id, content, meta)
    VALUES ($1, $2, $3, $4::jsonb)
    RETURNING id
  `, [SENDER_ID, recipientId, content, meta]);

  await query(`
    INSERT INTO dm_threads (user_a, user_b, last_message, last_message_at, unread_for_a, unread_for_b, last_message_id)
    VALUES (
      LEAST($1, $2), GREATEST($1, $2),
      LEFT($3, 100), NOW(),
      CASE WHEN LEAST($1, $2) = $1 THEN 0 ELSE 1 END,
      CASE WHEN LEAST($1, $2) = $1 THEN 1 ELSE 0 END,
      $4
    )
    ON CONFLICT (user_a, user_b) DO UPDATE SET
      last_message    = EXCLUDED.last_message,
      last_message_at = NOW(),
      last_message_id = EXCLUDED.last_message_id,
      unread_for_a    = dm_threads.unread_for_a + CASE WHEN dm_threads.user_a = $1 THEN 0 ELSE 1 END,
      unread_for_b    = dm_threads.unread_for_b + CASE WHEN dm_threads.user_a = $1 THEN 1 ELSE 0 END
  `, [SENDER_ID, recipientId, content, dm.id]);

  return dm.id;
}

async function _sendEmail(toEmail, lang, textBody) {
  if (!toEmail) return null;
  const subject = lang === 'es'
    ? 'Tu pago en PNPtv! — método alternativo 🤝'
    : 'Your PNPtv! payment — alternative option 🤝';

  // Light HTML wrap — most clients will show the plain text identically.
  const html = `<div style="font-family:system-ui,-apple-system,sans-serif;font-size:15px;line-height:1.55;color:#1c1c1e;max-width:520px;margin:0 auto;padding:20px;">
    <pre style="white-space:pre-wrap;font-family:inherit;font-size:inherit;color:inherit;margin:0;">${textBody.replace(/</g,'&lt;').replace(/>/g,'&gt;')}</pre>
  </div>`;

  try {
    const result = await emailService.send({ to: toEmail, subject, text: textBody, html });
    if (result?.success === false) return null;
    return new Date();
  } catch (err) {
    logger.warn('[paymentRecoveryDm] email send failed', { to: toEmail, err: err.message });
    return null;
  }
}

async function runSweep() {
  const started = Date.now();
  let candidates;
  try {
    candidates = await _candidates();
  } catch (err) {
    logger.error('[paymentRecoveryDm] candidate query failed', { err: err.message });
    return { total: 0, errors: 1 };
  }

  if (!candidates.length) {
    logger.info('[paymentRecoveryDm] sweep: nothing to send');
    return { total: 0 };
  }

  let dmSent = 0, emailSent = 0, logged = 0, errors = 0;

  for (const row of candidates) {
    const lang = String(row.language || '').toLowerCase().startsWith('es') ? 'es' : 'en';
    const amount = Number(row.amount_usd);
    const planLabel = row.plan_label || row.plan_id || 'PRIME';
    const content = _buildCopy(lang, amount, planLabel);

    try {
      await _sendDm(row.pnptv_user_id, content);
      dmSent++;

      const emailAt = await _sendEmail(row.buyer_email, lang, content);
      if (emailAt) emailSent++;

      await query(`
        INSERT INTO remitly_recovery_log
          (checkout_payment_id, pnptv_user_id, buyer_email, amount_usd, plan_id, dm_sent_at, email_sent_at)
        VALUES ($1, $2, $3, $4, $5, NOW(), $6)
        ON CONFLICT (checkout_payment_id) DO NOTHING
      `, [row.payment_id, row.pnptv_user_id, row.buyer_email, amount, row.plan_id, emailAt]);
      logged++;

      setImmediate(async () => {
        try {
          const slackOps = require('./slackOpsService');
          if (slackOps.notifyPaymentPending) {
            await slackOps.notifyPaymentPending({
              orderId: `PNP-${row.payment_id}`,
              userId: String(row.pnptv_user_id),
              amount,
              currency: 'USD',
              plan: planLabel,
              provider: 'Remitly recovery DM',
            });
          }
        } catch { /* fire-and-forget */ }
      });
    } catch (err) {
      errors++;
      logger.error('[paymentRecoveryDm] send failed', { paymentId: row.payment_id, err: err.message });
    }
  }

  const summary = { total: candidates.length, dmSent, emailSent, logged, errors, durationMs: Date.now() - started };
  logger.info('[paymentRecoveryDm] sweep complete', summary);
  return summary;
}

module.exports = { runSweep };
