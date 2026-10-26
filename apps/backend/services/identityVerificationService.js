/**
 * Identity Verification Service — 18 U.S.C. § 2257 compliance
 *
 * Manages the creator_2257_records table and the identity_verified / grace-period
 * columns on users. Used as a hard gate before enrollment submission, content
 * uploads, and live-stream provisioning.
 *
 * Persona hosted-flow integration: startPersonaInquiry / handlePersonaWebhook
 * provide automated government-ID verification as an alternative to manual upload.
 */

const { query } = require('../config/postgres');
const logger = require('../utils/logger');
const axios = require('axios');
const crypto = require('crypto');
const fs = require('fs').promises;
const path = require('path');
const NotificationEmitter = require('./notificationEmitter');
const sendSystemDM = require('./sendSystemDM');

const AI_DOC_MODEL = process.env.XAI_VISION_MODEL || 'grok-4.3';
const UPLOADS_ROOT = process.env.UPLOADS_ROOT || '/app/public';

class IdentityVerificationService {
  /**
   * Submit (or re-submit on rejection) a 2257 identity record for a user.
   * Uses an upsert on user_id so a re-submission after rejection replaces the
   * previous record and resets status to 'pending'.
   *
   * @param {string} userId
   * @param {{ legalName: string, dateOfBirth: string, idType: string, idDocumentPath: string, idSelfiePath?: string, ip?: string }} data
   * @returns {Promise<object>} The inserted/updated record row
   */
  static async submit2257Record(userId, { legalName, dateOfBirth, idType, idDocumentPath, idSelfiePath = null, ip = null }) {
    if (!userId) throw new Error('userId is required');
    if (!legalName || !legalName.trim()) throw new Error('Legal name is required');
    if (!dateOfBirth) throw new Error('Date of birth is required');

    const VALID_ID_TYPES = new Set(['passport', 'drivers_license', 'national_id', 'state_id', 'other']);
    if (!VALID_ID_TYPES.has(idType)) {
      throw new Error('Invalid id_type. Must be one of: passport, drivers_license, national_id, state_id, other');
    }

    // Validate date of birth — must be a real date and performer must be at least 18
    const dob = new Date(dateOfBirth);
    if (isNaN(dob.getTime())) throw new Error('Invalid date of birth');
    const now = new Date();
    const age = (now - dob) / (365.25 * 24 * 60 * 60 * 1000);
    if (age < 18) {
      throw new Error('Performers must be 18 years of age or older');
    }
    if (age > 130) {
      throw new Error('Invalid date of birth');
    }

    // Check if user is currently banned from resubmitting, and skip the upsert
    // entirely when an approved record already exists — enrollment auto-creates
    // pending records but must never downgrade an already-approved one.
    const { rows: banCheck } = await query(
      `SELECT verification_status, banned_from_applying_until FROM creator_2257_records WHERE user_id = $1`,
      [userId]
    );
    if (banCheck.length) {
      if (banCheck[0].verification_status === 'approved') {
        // Return the existing approved row without touching it.
        const { rows: existing } = await query(
          `SELECT * FROM creator_2257_records WHERE user_id = $1`,
          [userId]
        );
        return existing[0];
      }
      if (banCheck[0].banned_from_applying_until) {
        const banUntil = new Date(banCheck[0].banned_from_applying_until);
        if (banUntil > new Date()) {
          const formatted = banUntil.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
          throw new Error(`You are not allowed to resubmit until ${formatted}. Contact support if you believe this is an error.`);
        }
      }
    }

    const { rows } = await query(
      `INSERT INTO creator_2257_records
         (user_id, legal_name, date_of_birth, id_type, id_document_path, id_selfie_path,
          verification_status, submitted_at, ip_address)
       VALUES ($1, $2, $3::date, $4, $5, $6, 'pending', NOW(), $7::inet)
       ON CONFLICT (user_id) DO UPDATE SET
         legal_name              = EXCLUDED.legal_name,
         date_of_birth           = EXCLUDED.date_of_birth,
         id_type                 = EXCLUDED.id_type,
         id_document_path        = EXCLUDED.id_document_path,
         id_selfie_path          = EXCLUDED.id_selfie_path,
         verification_status     = 'pending',
         submitted_at            = NOW(),
         verified_at             = NULL,
         verified_by             = NULL,
         admin_notes             = NULL,
         ip_address              = EXCLUDED.ip_address,
         resubmission_count      = CASE
           WHEN creator_2257_records.verification_status = 'rejected'
           THEN creator_2257_records.resubmission_count + 1
           ELSE creator_2257_records.resubmission_count
         END,
         banned_from_applying_until = NULL
       RETURNING *`,
      [userId, legalName.trim(), dateOfBirth, idType, idDocumentPath, idSelfiePath, ip]
    );

    // Fire-and-forget AI extraction. Never block the user on this.
    setImmediate(() => {
      IdentityVerificationService.analyzeDocumentWithAI(userId, {
        submittedName: legalName.trim(),
        submittedDob: dateOfBirth,
      }).catch(err => logger.warn('2257 AI: background analysis error', { userId, error: err.message }));
    });

    return rows[0];
  }

  /**
   * Approve a 2257 record. Sets verification_status='approved' on the record
   * and identity_verified=TRUE on the users row.
   *
   * @param {string} userId - The creator being approved
   * @param {string} adminId - The admin performing the approval
   * @param {string|null} notes
   * @returns {Promise<object>} Updated record row
   */
  static async approve2257Record(userId, adminId, notes = null) {
    if (!userId) throw new Error('userId is required');
    if (!adminId) throw new Error('adminId is required');

    // Mandatory email — 2257 approval fires Slack ext-<handle> onboarding
    // and Zoho CRM sync fire-and-forget; both silently no-op without email.
    const { requireUserEmail } = require('./creatorService');
    await requireUserEmail(userId);

    const { rows: recordRows } = await query(
      `UPDATE creator_2257_records
         SET verification_status = 'approved',
             verified_at         = NOW(),
             verified_by         = $2,
             admin_notes         = $3
       WHERE user_id = $1
       RETURNING *`,
      [userId, adminId, notes]
    );
    if (!recordRows.length) {
      throw new Error('No 2257 record found for this user');
    }

    await query(
      `UPDATE users
         SET identity_verified    = TRUE,
             identity_verified_at = NOW()
       WHERE id = $1`,
      [userId]
    );

    logger.info(`2257: record approved for user ${userId} by admin ${adminId}`);

    // Sync approval to Zoho CRM Contact via the canonical single-user sync so
    // all Contact fields (including the new lifecycle segment) refresh at once.
    setImmediate(async () => {
      try {
        const zohoSync = require('./zohoSyncService');
        await zohoSync.syncOneUser(String(userId));
      } catch (crmErr) {
        logger.warn('2257: Zoho CRM sync failed (non-fatal)', { userId, error: crmErr.message });
      }
    });

    // Fire the Slack onboarding sequence immediately (fire-and-forget, no-op
    // if creator has no #ext-[handle] channel or SLACK_BOT_TOKEN is missing).
    // Idempotent via users.slack_onboarded_at — safe to re-run.
    setImmediate(async () => {
      try {
        const onboarding = require('./creatorOnboardingService');
        const res = await onboarding.sendOnboarding(userId);
        if (res.sent) {
          await onboarding.notifyAdminNewCreator(userId);
        }
      } catch (obErr) {
        logger.warn('2257: Slack onboarding trigger failed (non-fatal)', {
          userId,
          error: obErr.message,
        });
      }
    });

    // Identity was the last gate that could have been holding the creator's
    // onboarding lock. Try to unlock. checkAndMaybeUnlockCreator is idempotent
    // and no-ops if payout or terms are still missing; safe to fire and forget.
    // Required late so we don't create a circular require at module load.
    try {
      const CreatorService = require('./creatorService');
      await CreatorService.checkAndMaybeUnlockCreator(userId);
    } catch (unlockErr) {
      logger.warn('2257 approve → auto-unlock check failed (non-fatal)', {
        userId,
        error: unlockErr.message,
      });
    }

    // Notify via all available channels — non-fatal if any fail.
    setImmediate(async () => {
      try {
        const { rows: userRows } = await query(
          `SELECT first_name, username, telegram, language FROM users WHERE id = $1`,
          [userId]
        );
        const u = userRows[0];
        if (!u) return;

        const name = u.first_name || u.username || 'Creator';
        const isEs = (u.language || 'en').startsWith('es');

        const msgEn = `✅ Your identity verification has been approved. Creator tools (uploads, live, content) are now fully unlocked on PNPtv.app.`;
        const msgEs = `✅ Tu verificación de identidad ha sido aprobada. Las herramientas de creador (subidas, live, contenido) están completamente disponibles en PNPtv.app.`;
        const msg = isEs ? msgEs : msgEn;

        // 1. In-app notification + push
        NotificationEmitter.emit({
          type: 'identity_verified',
          category: 'system',
          priority: 'high',
          actorId: adminId,
          targetUserId: String(userId),
          entityType: 'user',
          entityId: String(userId),
          message: isEs ? '✅ Verificación de identidad aprobada.' : '✅ Identity verification approved.',
          metadata: {
            url: '/creator-studio',
            pushTitle: isEs ? 'Identidad verificada ✅' : 'Identity verified ✅',
            pushBody: isEs ? 'Ya puedes subir contenido, hacer lives y publicar en PNPtv.' : 'You can now upload content, go live, and post on PNPtv.',
          },
        }).catch(() => {});

        // 2. DM from Cristina
        const dmContent = isEs
          ? [`¡Hola ${name}! 🎉 Tu verificación de identidad (18 U.S.C. § 2257) ha sido aprobada.`, ``, `Ya tienes acceso completo a todas las herramientas de creador: subida de contenido, transmisiones en vivo y publicación exclusiva.`, ``, `¡Bienvenido/a al equipo creador de PNPtv!`].join('\n')
          : [`Hey ${name}! 🎉 Your identity verification (18 U.S.C. § 2257) has been approved.`, ``, `You now have full access to all creator tools: content uploads, live streaming, and exclusive posts.`, ``, `Welcome to the PNPtv creator team!`].join('\n');
        await sendSystemDM('8552451957', String(userId), dmContent, query).catch(() => {});

        // 3. Telegram
        if (u.telegram) {
          try {
            const { getBotInstance } = require('../bot/core/bot');
            const bot = getBotInstance();
            if (bot) await bot.telegram.sendMessage(u.telegram, msg);
          } catch (tgErr) {
            logger.warn('2257: failed to notify via Telegram (non-fatal)', { userId, error: tgErr.message });
          }
        }

        logger.info('2257: approval notifications delivered', { userId });
      } catch (notifyErr) {
        logger.warn('2257: failed to send approval notifications (non-fatal)', { userId, error: notifyErr.message });
      }
    });

    return recordRows[0];
  }

  /**
   * Reject a 2257 record. Does NOT set identity_verified on users.
   * Notes (free-text) are mandatory. Reason (picklist) is optional but recommended
   * so Zoho CRM Application_Rejection_Reason can segment.
   *
   * @param {string} userId
   * @param {string} adminId
   * @param {string} notes - Free-text explanation (required)
   * @param {string|null} [reason] - One of: identity_issue | underage_docs |
   *   duplicate_account | off_platform_solicitation | incomplete_docs | other
   * @returns {Promise<object>} Updated record row
   */
  static async reject2257Record(userId, adminId, notes, reason = null) {
    if (!userId) throw new Error('userId is required');
    if (!adminId) throw new Error('adminId is required');
    if (!notes || !notes.trim()) throw new Error('Rejection reason (notes) is required');

    const VALID_REASONS = new Set([
      'identity_issue', 'underage_docs', 'duplicate_account',
      'off_platform_solicitation', 'incomplete_docs', 'other',
    ]);
    const cleanReason = reason && VALID_REASONS.has(reason) ? reason : null;

    // If the record was previously approved, determine ban status based on resubmission_count
    const { rows: existing } = await query(
      `SELECT verification_status, resubmission_count FROM creator_2257_records WHERE user_id = $1`,
      [userId]
    );
    if (!existing.length) throw new Error('No 2257 record found for this user');

    const wasApproved = existing[0].verification_status === 'approved';
    // Ban on second rejection: first rejection allows one resubmit; if they've already resubmitted once, ban them
    const banUser = existing[0].resubmission_count >= 1;

    const { rows } = await query(
      `UPDATE creator_2257_records
         SET verification_status        = 'rejected',
             verified_at                = NOW(),
             verified_by                = $2,
             admin_notes                = $3,
             rejection_reason           = $5,
             banned_from_applying_until = CASE WHEN $4 THEN NOW() + INTERVAL '6 months' ELSE banned_from_applying_until END
       WHERE user_id = $1
       RETURNING *`,
      [userId, adminId, notes.trim(), banUser, cleanReason]
    );

    // Revoke identity_verified + stamp lifecycle on users table.
    // 2257 rejection is treated as an application review event for CRM purposes.
    if (wasApproved) {
      await query(
        `UPDATE users SET
           identity_verified = FALSE,
           identity_verified_at = NULL,
           application_reviewed_at = NOW(),
           application_rejection_reason = $2,
           updated_at = NOW()
         WHERE id = $1`,
        [userId, cleanReason]
      );
    } else {
      await query(
        `UPDATE users SET
           application_reviewed_at = NOW(),
           application_rejection_reason = $2,
           updated_at = NOW()
         WHERE id = $1`,
        [userId, cleanReason]
      );
    }

    // JIT Zoho CRM sync so Documents_Status + rejection lifecycle fields propagate.
    setImmediate(async () => {
      try {
        const zohoSync = require('./zohoSyncService');
        await zohoSync.syncOneUser(String(userId));
      } catch (crmErr) {
        logger.warn('2257 reject: Zoho CRM sync failed (non-fatal)', { userId, error: crmErr.message });
      }
    });

    logger.info(`2257: record rejected for user ${userId} by admin ${adminId}, wasApproved=${wasApproved}, banned=${banUser}, reason: ${notes.trim()}`);

    setImmediate(async () => {
      try {
        const { rows: userRows } = await query(
          `SELECT first_name, username, telegram, language FROM users WHERE id = $1`,
          [userId]
        );
        const u = userRows[0];
        if (!u) return;

        const isEs = (u.language || 'en').startsWith('es');
        let msg;
        if (banUser) {
          const banDate = rows[0].banned_from_applying_until
            ? new Date(rows[0].banned_from_applying_until).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
            : '6 months from now';
          msg = isEs
            ? `🚫 Tu verificación de identidad fue rechazada nuevamente.\n\nMotivo: ${notes.trim()}\n\nDebido a envíos fallidos repetidos, no puedes reenviar hasta ${banDate}. Contacta soporte si crees que esto es un error.`
            : `🚫 Your 2257 identity verification was rejected again.\n\nReason: ${notes.trim()}\n\nDue to repeated failed submissions, you cannot resubmit until ${banDate}. Contact support if you believe this is an error.`;
        } else {
          msg = isEs
            ? `⚠️ Tu verificación de identidad no fue aprobada.\n\nMotivo: ${notes.trim()}\n\nPuedes reenviar una vez con documentos corregidos en:\nhttps://pnptv.app/creators/apply#identity-verification`
            : `⚠️ Your 2257 identity verification was not approved.\n\nReason: ${notes.trim()}\n\nYou may resubmit once with corrected documents at:\nhttps://pnptv.app/creators/apply#identity-verification`;
        }

        // In-app notification
        NotificationEmitter.emit({
          type: 'identity_rejected',
          category: 'system',
          priority: 'high',
          actorId: adminId,
          targetUserId: String(userId),
          entityType: 'user',
          entityId: String(userId),
          message: isEs ? '⚠️ Verificación de identidad no aprobada.' : '⚠️ Identity verification not approved.',
          metadata: {
            url: '/creators/apply#identity-verification',
            pushTitle: isEs ? 'Verificación de identidad ⚠️' : 'Identity verification ⚠️',
            pushBody: isEs ? `Motivo: ${notes.trim().slice(0, 80)}` : `Reason: ${notes.trim().slice(0, 80)}`,
          },
        }).catch(() => {});

        // DM from Cristina
        const dmMsg = msg;
        await sendSystemDM('8552451957', String(userId), dmMsg, query).catch(() => {});

        // Telegram
        if (u.telegram) {
          try {
            const { getBotInstance } = require('../bot/core/bot');
            const bot = getBotInstance();
            if (bot) await bot.telegram.sendMessage(u.telegram, msg);
          } catch (tgErr) {
            logger.warn('2257: failed to notify rejection via Telegram (non-fatal)', { userId, error: tgErr.message });
          }
        }
      } catch (notifyErr) {
        logger.warn('2257: failed to notify creator of rejection (non-fatal)', { userId, error: notifyErr.message });
      }
    });

    return rows[0];
  }

  /**
   * Fetch the 2257 record for a user, or null if none exists.
   *
   * @param {string} userId
   * @returns {Promise<object|null>}
   */
  static async get2257Record(userId) {
    if (!userId) return null;
    const { rows } = await query(
      `SELECT * FROM creator_2257_records WHERE user_id = $1`,
      [userId]
    );
    return rows[0] || null;
  }

  /**
   * Determine whether a user is 2257-compliant.
   *
   * A user is compliant if:
   *   (a) identity_verified is TRUE, OR
   *   (b) identity_verification_required_by is set and is in the future
   *       (grace period for existing active creators)
   *
   * Accepts a plain user object — does NOT hit the database. The caller is
   * responsible for loading the necessary columns from users.
   *
   * @param {{ identity_verified: boolean, identity_verification_required_by: Date|string|null }} user
   * @returns {boolean}
   */
  static is2257Compliant(user) {
    if (!user) return false;
    if (user.identity_verified === true) return true;
    if (user.identity_verification_required_by) {
      const deadline = new Date(user.identity_verification_required_by);
      if (!isNaN(deadline.getTime()) && deadline > new Date()) {
        return true; // within grace period
      }
    }
    return false;
  }

  /**
   * List all 2257 records, optionally filtered by status.
   * Joins with users to include username and display_name.
   *
   * @param {string|null} status - 'pending' | 'approved' | 'rejected' | null (all)
   * @returns {Promise<Array>}
   */
  static async list2257Records(status = null) {
    const VALID_STATUSES = new Set(['pending', 'approved', 'rejected']);
    const params = [];
    let whereClause = '';
    if (status && VALID_STATUSES.has(status)) {
      whereClause = 'WHERE r.verification_status = $1';
      params.push(status);
    }

    const { rows } = await query(
      `SELECT
         r.id,
         r.user_id,
         r.legal_name,
         r.date_of_birth,
         r.id_type,
         r.id_document_path,
         r.id_selfie_path,
         r.verification_status,
         r.submitted_at,
         r.verified_at,
         r.verified_by,
         r.admin_notes,
         r.ip_address,
         r.resubmission_count,
         r.banned_from_applying_until,
         r.ai_extracted_name,
         r.ai_extracted_dob,
         r.ai_extracted_doc_type,
         r.ai_extracted_expiry,
         r.ai_extracted_country,
         r.ai_confidence_score,
         r.ai_flags,
         r.ai_analyzed_at,
         r.ai_error,
         u.username,
         u.first_name,
         u.last_name,
         u.creator_status,
         (u.email IS NOT NULL AND u.email <> '') AS has_email
       FROM creator_2257_records r
       JOIN users u ON u.id = r.user_id
       ${whereClause}
       ORDER BY
         CASE r.verification_status WHEN 'pending' THEN 0 WHEN 'rejected' THEN 1 ELSE 2 END,
         r.submitted_at DESC`,
      params
    );
    return rows;
  }

  /**
   * Export all approved 2257 records as a JSON-serializable array.
   * Includes the id_document_path for compliance record inspection.
   * This endpoint must be admin-only and audit-logged at the route level.
   *
   * @returns {Promise<Array>}
   */
  static async export2257Records() {
    const { rows } = await query(
      `SELECT
         r.id,
         r.user_id,
         r.legal_name,
         r.date_of_birth,
         r.id_type,
         r.id_document_path,
         r.id_selfie_path,
         r.verification_status,
         r.submitted_at,
         r.verified_at,
         r.verified_by,
         r.admin_notes,
         r.ip_address,
         u.username,
         u.first_name,
         u.last_name
       FROM creator_2257_records r
       JOIN users u ON u.id = r.user_id
       WHERE r.verification_status = 'approved'
       ORDER BY r.submitted_at DESC`
    );
    // Stamp the export with the records custodian (28 C.F.R. § 75.1(c)).
    // Missing env vars are flagged inline so an operator can see the gap.
    return {
      custodian: {
        name: process.env.CUSTODIAN_NAME || null,
        address: process.env.CUSTODIAN_ADDRESS || null,
        email: process.env.CUSTODIAN_EMAIL || null,
      },
      exported_at: new Date().toISOString(),
      records: rows,
    };
  }
  /**
   * Analyze a submitted government-ID document with xAI Grok-4.3 vision.
   * Extracts legal_name, date_of_birth, doc_type, expiry, country and derives
   * flags (blurry, under_18, expired, name_mismatch). Persists into the
   * ai_extracted_* columns on creator_2257_records so admins see AI-populated
   * fields in the review panel. Non-throwing — failures are logged and stored
   * in ai_error rather than propagated.
   *
   * @param {string} userId
   * @param {{ submittedName?: string, submittedDob?: string }} [context]
   * @returns {Promise<object|null>} extraction payload or null on hard failure
   */
  static async analyzeDocumentWithAI(userId, context = {}) {
    if (!process.env.GROK_API_KEY) {
      logger.warn('2257 AI: GROK_API_KEY not set — skipping analysis', { userId });
      return null;
    }

    const { rows } = await query(
      `SELECT id_document_path FROM creator_2257_records WHERE user_id = $1`,
      [userId]
    );
    if (!rows.length || !rows[0].id_document_path) {
      logger.warn('2257 AI: no id_document_path for user', { userId });
      return null;
    }

    const relPath = rows[0].id_document_path.replace(/^\/+/, '');
    const absPath = path.join(UPLOADS_ROOT, relPath);
    let imageBuffer;
    try {
      imageBuffer = await fs.readFile(absPath);
    } catch (readErr) {
      const errMsg = `Could not read document at ${absPath}: ${readErr.message}`;
      logger.warn('2257 AI: file read failed', { userId, error: errMsg });
      await query(
        `UPDATE creator_2257_records SET ai_error = $2, ai_analyzed_at = NOW() WHERE user_id = $1`,
        [userId, errMsg]
      );
      return null;
    }

    const ext = path.extname(absPath).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    const b64 = imageBuffer.toString('base64');
    const dataUrl = `data:${mime};base64,${b64}`;

    const prompt = `You are a KYC document analyzer. Extract structured data from this government-issued ID.

Return ONLY a raw JSON object (no markdown fences, no prose) with these exact keys:
{
  "legal_name": string or null,
  "date_of_birth": "YYYY-MM-DD" or null,
  "doc_type": one of "passport" | "drivers_license" | "national_id" | "state_id" | "other" | null,
  "expiry_date": "YYYY-MM-DD" or null,
  "country": ISO 3166-1 alpha-3 code (e.g. "USA", "COL", "MEX") or null,
  "confidence": number 0.0-1.0 (your confidence in the extraction as a whole),
  "flags": array of strings from: "blurry", "under_18", "expired", "face_missing", "not_an_id", "handwritten_edits"
}

Rules:
- Under_18 means computed age from date_of_birth < 18 at today's date.
- Expired means expiry_date < today.
- If you cannot read the document at all, set every field to null and add "not_an_id" or "blurry" to flags.
- Do NOT wrap the JSON in code fences. Do NOT add commentary.`;

    const startedAt = Date.now();
    let aiJson = null;
    let rawContent = null;
    let errorMsg = null;

    try {
      const resp = await axios.post(
        'https://api.x.ai/v1/chat/completions',
        {
          model: AI_DOC_MODEL,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: dataUrl } },
            ],
          }],
          max_tokens: 500,
          temperature: 0,
        },
        {
          headers: {
            Authorization: `Bearer ${process.env.GROK_API_KEY}`,
            'Content-Type': 'application/json',
          },
          timeout: 60000,
        }
      );

      rawContent = resp.data?.choices?.[0]?.message?.content?.trim() || '';
      const cleaned = rawContent.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
      aiJson = JSON.parse(cleaned);
    } catch (aiErr) {
      errorMsg = aiErr.response?.data
        ? `xAI ${aiErr.response.status}: ${JSON.stringify(aiErr.response.data).slice(0, 200)}`
        : (aiErr.message || 'unknown xAI error');
      logger.warn('2257 AI: extraction failed', { userId, error: errorMsg, rawContent: rawContent?.slice(0, 200) });
    }

    const flags = Array.isArray(aiJson?.flags) ? aiJson.flags.filter(f => typeof f === 'string') : [];

    // Derive name_mismatch server-side (more reliable than trusting the model)
    if (aiJson?.legal_name && context.submittedName) {
      const norm = s => s.toLowerCase().replace(/[^a-z\s]/g, '').split(/\s+/).filter(Boolean).sort().join(' ');
      if (norm(aiJson.legal_name) !== norm(context.submittedName) && !flags.includes('name_mismatch')) {
        flags.push('name_mismatch');
      }
    }

    // Derive under_18 server-side
    if (aiJson?.date_of_birth) {
      const dob = new Date(aiJson.date_of_birth);
      if (!isNaN(dob.getTime())) {
        const ageMs = Date.now() - dob.getTime();
        const ageYears = ageMs / (365.25 * 24 * 60 * 60 * 1000);
        if (ageYears < 18 && !flags.includes('under_18')) flags.push('under_18');
      }
    }

    // Derive expired server-side
    if (aiJson?.expiry_date) {
      const exp = new Date(aiJson.expiry_date);
      if (!isNaN(exp.getTime()) && exp < new Date() && !flags.includes('expired')) {
        flags.push('expired');
      }
    }

    await query(
      `UPDATE creator_2257_records
         SET ai_extracted_name    = $2,
             ai_extracted_dob     = $3::date,
             ai_extracted_doc_type = $4,
             ai_extracted_expiry  = $5::date,
             ai_extracted_country = $6,
             ai_confidence_score  = $7,
             ai_flags             = $8,
             ai_raw_response      = $9::jsonb,
             ai_analyzed_at       = NOW(),
             ai_error             = $10
       WHERE user_id = $1`,
      [
        userId,
        aiJson?.legal_name || null,
        aiJson?.date_of_birth || null,
        aiJson?.doc_type || null,
        aiJson?.expiry_date || null,
        aiJson?.country || null,
        typeof aiJson?.confidence === 'number' ? aiJson.confidence : null,
        flags,
        aiJson ? JSON.stringify(aiJson) : null,
        errorMsg,
      ]
    );

    logger.info('2257 AI: analysis complete', {
      userId,
      ok: !!aiJson,
      confidence: aiJson?.confidence,
      flags,
      durationMs: Date.now() - startedAt,
    });

    return { ...aiJson, flags, error: errorMsg };
  }

  /**
   * Returns true when both PERSONA_API_KEY and PERSONA_TEMPLATE_ID env vars are set.
   * Used by controllers to decide whether to surface the Persona path in the UI.
   *
   * @returns {boolean}
   */
  static isPersonaConfigured() {
    return !!(process.env.PERSONA_API_KEY && process.env.PERSONA_TEMPLATE_ID);
  }

  /**
   * Create a Persona hosted-flow inquiry for a user and upsert the inquiry ID
   * into creator_2257_records (placeholder row — real data arrives via webhook).
   *
   * @param {string} userId
   * @param {string} redirectUri  - Where Persona redirects after the user completes the flow
   * @returns {Promise<{ inquiryId: string, sessionToken: string, hostedFlowUrl: string }>}
   */
  static async startPersonaInquiry(userId, redirectUri) {
    if (!process.env.PERSONA_API_KEY) {
      throw new Error('Persona not configured');
    }
    if (!userId) throw new Error('userId is required');

    const response = await axios.post(
      'https://withpersona.com/api/v1/inquiries',
      {
        data: {
          attributes: {
            inquiryTemplateId: process.env.PERSONA_TEMPLATE_ID,
            referenceId: `pnptv_${userId}`,
            redirectUri: redirectUri,
          },
        },
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.PERSONA_API_KEY}`,
          'Persona-Version': '2023-01-05',
          'Content-Type': 'application/json',
          'Key-Inflection': 'camel',
        },
        timeout: 15000,
      }
    );

    const inquiryId = response.data?.data?.id;
    const sessionToken = response.data?.data?.attributes?.sessionToken;

    if (!inquiryId) {
      throw new Error('Persona API returned no inquiry ID');
    }

    // Upsert a placeholder 2257 record so the inquiry_id is tracked immediately.
    // Real legal_name / date_of_birth will be populated when the webhook fires.
    await query(
      `INSERT INTO creator_2257_records
         (user_id, legal_name, date_of_birth, id_type, id_document_path,
          persona_inquiry_id, persona_status, verification_status, submitted_at)
       VALUES ($1, '', '1900-01-01', 'passport', '', $2, 'pending', 'pending', NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         persona_inquiry_id  = EXCLUDED.persona_inquiry_id,
         persona_status      = 'pending',
         verification_status = 'pending',
         submitted_at        = NOW(),
         verified_at         = NULL,
         verified_by         = NULL,
         admin_notes         = NULL`,
      [userId, inquiryId]
    );

    logger.info(`2257: Persona inquiry created for user ${userId}`, { inquiryId });

    return {
      inquiryId,
      sessionToken: sessionToken || null,
      hostedFlowUrl: `https://withpersona.com/verify?inquiry-id=${inquiryId}${sessionToken ? `&session-token=${sessionToken}` : ''}`,
    };
  }

  /**
   * Process an incoming Persona webhook. Verifies the HMAC-SHA256 signature,
   * then handles inquiry.approved / inquiry.declined / inquiry.failed events.
   *
   * @param {string} rawBody      - Raw request body string (before JSON.parse)
   * @param {string} signatureHeader  - Value of the `persona-signature` HTTP header
   * @returns {Promise<{ processed: boolean, event: string }>}
   */
  static async handlePersonaWebhook(rawBody, signatureHeader) {
    if (!process.env.PERSONA_WEBHOOK_SECRET) {
      throw new Error('PERSONA_WEBHOOK_SECRET is not configured');
    }

    // Persona signature format: "t=<timestamp>,v1=<hex-sig>"
    // Signed payload: "<timestamp>.<rawBody>"
    const parts = Object.fromEntries(
      signatureHeader.split(',').map((p) => {
        const idx = p.indexOf('=');
        return [p.slice(0, idx), p.slice(idx + 1)];
      })
    );
    const timestamp = parts.t;
    const expectedSig = parts.v1;

    if (!timestamp || !expectedSig) {
      throw new Error('Invalid Persona-Signature format — missing t or v1');
    }

    const MAX_DRIFT_SECONDS = 300; // 5 minutes
    const tsSeconds = parseInt(timestamp, 10);
    if (isNaN(tsSeconds) || Math.abs(Date.now() / 1000 - tsSeconds) > MAX_DRIFT_SECONDS) {
      throw new Error('Persona webhook timestamp invalid or too old — possible replay attack');
    }

    const hmac = crypto
      .createHmac('sha256', process.env.PERSONA_WEBHOOK_SECRET)
      .update(`${timestamp}.${rawBody}`)
      .digest('hex');

    if (!crypto.timingSafeEqual(Buffer.from(hmac, 'hex'), Buffer.from(expectedSig, 'hex'))) {
      throw new Error('Invalid Persona webhook signature');
    }

    const payload = JSON.parse(rawBody);
    const eventType = payload?.data?.type;
    const attributes = payload?.data?.attributes || {};
    const referenceId = attributes.referenceId;
    const userId = referenceId?.replace(/^pnptv_/, '') || null;

    if (!userId) {
      logger.warn('Persona webhook: no userId extracted from referenceId', { referenceId, eventType });
      return { processed: true, event: eventType };
    }

    if (eventType === 'inquiry.approved') {
      // Extract name + birthdate from Persona fields if present
      const fields = attributes.fields || {};
      const nameFirst = fields.nameFirst?.value || fields['name-first']?.value || '';
      const nameLast = fields.nameLast?.value || fields['name-last']?.value || '';
      const birthdate = fields.birthdate?.value || fields.dateOfBirth?.value || null;
      const legalName = [nameFirst, nameLast].filter(Boolean).join(' ') || null;

      // Approve the record in our system
      await IdentityVerificationService.approve2257Record(
        userId,
        'persona-system',
        'Auto-approved via Persona identity verification'
      );

      // Update persona_status and backfill legal_name / date_of_birth if available
      await query(
        `UPDATE creator_2257_records
           SET persona_status  = 'approved',
               legal_name      = COALESCE(NULLIF($2, ''), legal_name),
               date_of_birth   = COALESCE($3::date, date_of_birth)
         WHERE user_id = $1`,
        [userId, legalName || '', birthdate || null]
      );

      logger.info(`2257: Persona inquiry approved for user ${userId}`);

    } else if (eventType === 'inquiry.declined') {
      await query(
        `UPDATE creator_2257_records SET persona_status = 'declined' WHERE user_id = $1`,
        [userId]
      );

      await IdentityVerificationService.reject2257Record(
        userId,
        'persona-system',
        'Identity verification declined by Persona automated review',
        'identity_issue'
      );

      logger.info(`2257: Persona inquiry declined for user ${userId}`);

    } else if (eventType === 'inquiry.failed') {
      // Technical failure — do NOT reject. User should retry.
      await query(
        `UPDATE creator_2257_records SET persona_status = 'failed' WHERE user_id = $1`,
        [userId]
      );

      logger.warn(`2257: Persona inquiry failed (technical) for user ${userId}`, { eventType });

    } else {
      // Unhandled event type — no-op
      logger.info(`2257: Persona webhook no-op for event type '${eventType}'`, { userId });
    }

    return { processed: true, event: eventType };
  }
}

module.exports = IdentityVerificationService;
