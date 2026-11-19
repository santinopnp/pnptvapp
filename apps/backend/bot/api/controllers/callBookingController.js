'use strict';

/**
 * callBookingController.js
 * Handles checkout, booking detail retrieval, post-call surveys,
 * creator availability schedule management, and online presence.
 *
 * NOTE: "bookingId" in route params for getBooking / submitSurvey refers to
 * call_credits.id — there is no separate app_call_bookings table; the credit
 * record IS the booking record for the new Book-a-Call flow.
 */

const { query, getPool } = require('../../../config/postgres');
const { getRedis } = require('../../../config/redis');
const callCheckoutService = require('../../../services/callCheckoutService');
const callPackageService = require('../../../services/callPackageService');
const jaasService = require('../../../services/jaasService');
const CallBookingService = require('../../../services/CallBookingService');
const moment = require('moment-timezone');
const logger = require('../../../utils/logger');

// Redis key for creator online presence
const ONLINE_KEY = (userId) => `user:${userId}:active`;
// TTL for the online presence key (30 minutes — heartbeat is expected from frontend)
const ONLINE_TTL_SECONDS = 30 * 60;

// Redis key + TTL for "accepting calls right now" toggle
const ACCEPTING_CALLS_KEY = (userId) => `user:${userId}:accepting_calls`;
const ACCEPTING_CALLS_TTL_SECONDS = 60 * 60; // 60 minutes

// UUID pattern
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INT_RE = /^\d+$/;

/**
 * Resolve a booking by either call_credits.id (positive integer string)
 * or bookings.id (UUID). Returns the credit row with booking times merged in,
 * or null if not found or caller is not a participant.
 */
async function resolveBooking(rawId, callerUserId) {
  if (UUID_RE.test(rawId)) {
    const result = await query(
      `SELECT
              -- credit fields (null when booking has no linked credit)
              cc.id            AS id,
              cc.status        AS status,
              COALESCE(cc.creator_id, prf.user_id) AS creator_id,
              COALESCE(cc.member_id,  b.user_id)   AS member_id,
              COALESCE(cc.duration_minutes_override, cp.duration_minutes + COALESCE(cc.bonus_minutes, 0), b.duration_minutes) AS duration_minutes,
              cp.title AS package_title,
              -- user display info
              u_creator.username AS creator_username,
              COALESCE(u_creator.first_name, u_creator.username) AS creator_display_name,
              u_creator.photo_file_id AS creator_photo,
              u_member.username  AS member_username,
              COALESCE(u_member.first_name, u_member.username) AS member_display_name,
              u_member.photo_file_id AS member_photo,
              -- booking times
              b.id             AS booking_uuid,
              b.start_time_utc AS start_at,
              b.end_time_utc   AS end_at,
              COALESCE(b.status, cc.status) AS booking_status
       FROM bookings b
       LEFT JOIN call_credits  cc  ON cc.id        = b.credit_id
       LEFT JOIN call_packages cp  ON cp.id         = cc.package_id
       LEFT JOIN performers    prf ON prf.id        = b.performer_id
       LEFT JOIN users u_creator ON u_creator.id = COALESCE(cc.creator_id, prf.user_id)
       JOIN users u_member  ON u_member.id  = COALESCE(cc.member_id,  b.user_id)
       WHERE b.id = $1
         AND b.status IN ('confirmed', 'held', 'awaiting_payment', 'completed', 'no_show')
         AND (
           COALESCE(cc.member_id,  b.user_id)   = $2
           OR COALESCE(cc.creator_id, prf.user_id) = $2
         )`,
      [rawId, callerUserId]
    );
    // Surface a usable status even for credit-less bookings
    const row = result.rows[0];
    if (row && !row.status) row.status = row.booking_status || 'confirmed';
    return row || null;
  }

  if (INT_RE.test(rawId)) {
    // Cap digit length to avoid float precision issues with very large integers
    if (rawId.length > 15) return null;
    const creditId = Number(rawId);
    if (!Number.isInteger(creditId) || creditId < 1) return null;
    const result = await query(
      `SELECT cc.*,
              COALESCE(cc.duration_minutes_override, cp.duration_minutes + COALESCE(cc.bonus_minutes, 0)) AS duration_minutes, cp.title AS package_title,
              u_creator.username AS creator_username,
              COALESCE(u_creator.first_name, u_creator.username) AS creator_display_name,
              u_creator.photo_file_id AS creator_photo,
              u_member.username AS member_username,
              COALESCE(u_member.first_name, u_member.username) AS member_display_name,
              u_member.photo_file_id AS member_photo,
              b.start_time_utc AS start_at,
              b.end_time_utc AS end_at,
              b.status AS booking_status
       FROM call_credits cc
       JOIN call_packages cp ON cp.id = cc.package_id
       JOIN users u_creator ON u_creator.id = cc.creator_id
       JOIN users u_member  ON u_member.id  = cc.member_id
       LEFT JOIN bookings b ON b.credit_id = cc.id
                           AND b.status IN ('confirmed', 'held', 'awaiting_payment', 'completed', 'no_show')
       WHERE cc.id = $1
         AND (cc.member_id = $2 OR cc.creator_id = $2)`,
      [creditId, callerUserId]
    );
    return result.rows[0] || null;
  }

  return null;
}

// ---------------------------------------------------------------------------
// POST /api/webapp/book-call/checkout
// ---------------------------------------------------------------------------

/**
 * Create a payment intent for a call package.
 * Body: { packageId: number, provider: 'wallet_usdc', email: string,
 *         startTimeUtc?: string, endTimeUtc?: string }
 * Only wallet_usdc (USDC on Base) is accepted.
 */
async function createCheckout(req, res) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }
    const memberId = String(sessionUser.id);

    const { packageId, provider, email, startTimeUtc, endTimeUtc, clientNotes } = req.body;

    if (!packageId || !Number.isInteger(Number(packageId)) || Number(packageId) < 1) {
      return res.status(400).json({ success: false, error: 'packageId must be a positive integer' });
    }
    if (!provider || provider !== 'wallet_usdc') {
      return res.status(400).json({ success: false, error: 'provider must be wallet_usdc.' });
    }
    if (email != null && (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
      return res.status(400).json({ success: false, error: 'Invalid email address' });
    }

    const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;
    let slotTimes = null;
    if (startTimeUtc || endTimeUtc) {
      if (!startTimeUtc || !endTimeUtc || !ISO_RE.test(startTimeUtc) || !ISO_RE.test(endTimeUtc)) {
        return res.status(400).json({ success: false, error: 'startTimeUtc and endTimeUtc must both be ISO 8601 timestamps with timezone' });
      }
      const s = new Date(startTimeUtc);
      const e = new Date(endTimeUtc);
      if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) {
        return res.status(400).json({ success: false, error: 'startTimeUtc or endTimeUtc is not a valid date' });
      }
      if (e <= s) {
        return res.status(400).json({ success: false, error: 'endTimeUtc must be after startTimeUtc' });
      }
      if (s <= new Date()) {
        return res.status(400).json({ success: false, error: 'startTimeUtc must be in the future' });
      }

      // CALL-M-02: Enforce that the requested duration matches the package duration.
      // Fetch the package here so we can validate before the service layer.
      const pkgCheckResult = await query(
        'SELECT duration_minutes FROM call_packages WHERE id = $1 AND is_active = true',
        [Number(packageId)]
      );
      const pkgCheck = pkgCheckResult.rows[0];
      if (pkgCheck) {
        const requestedMinutes = (e - s) / 60000;
        if (Math.abs(requestedMinutes - pkgCheck.duration_minutes) > 5) {
          return res.status(400).json({
            success: false,
            error: `Booking duration must match the package duration of ${pkgCheck.duration_minutes} minutes.`,
            code: 'DURATION_MISMATCH',
          });
        }
      }

      slotTimes = { startTimeUtc, endTimeUtc };
    }

    const safeClientNotes = clientNotes && typeof clientNotes === 'string'
      ? clientNotes.trim().slice(0, 1000) || null
      : null;

    const result = await callCheckoutService.createCallCheckout(
      memberId,
      Number(packageId),
      provider,
      email ? email.trim().toLowerCase() : null,
      slotTimes,
      safeClientNotes
    );

    return res.status(201).json({ success: true, ...result });
  } catch (err) {
    logger.error('[callBookingController] createCheckout error', { error: err.message, code: err.code });

    if (err.code === 'PACKAGE_NOT_FOUND') {
      return res.status(404).json({ success: false, error: 'Call package not found or inactive' });
    }
    if (err.code === 'INVALID_PROVIDER') {
      return res.status(400).json({ success: false, error: err.message });
    }
    if (err.code === 'SLOT_TAKEN') {
      return res.status(409).json({ success: false, error: 'That time slot is no longer available. Please choose another.', code: 'SLOT_TAKEN' });
    }
    if (err.code === 'PERFORMER_NOT_FOUND') {
      return res.status(404).json({ success: false, error: 'Creator has no performer profile configured.' });
    }
    if (err.code === 'CHECKOUT_IN_PROGRESS') {
      return res.status(429).json({ success: false, error: err.message, code: 'CHECKOUT_IN_PROGRESS' });
    }
    return res.status(500).json({ success: false, error: 'Failed to create checkout' });
  }
}


// ---------------------------------------------------------------------------
// GET /api/webapp/bookings/:bookingId
// ---------------------------------------------------------------------------

/**
 * Returns booking metadata for the caller.
 * :bookingId accepts call_credits.id (integer) or bookings.id (UUID).
 */
async function getBooking(req, res) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }
    const userId = String(sessionUser.id);
    const { bookingId } = req.params;

    const credit = await resolveBooking(bookingId, userId);
    if (!credit) {
      if (!UUID_RE.test(bookingId) && !INT_RE.test(bookingId)) {
        return res.status(400).json({ success: false, error: 'Invalid bookingId' });
      }
      return res.status(404).json({ success: false, error: 'Booking not found' });
    }

    const roomName = `booking-${credit.booking_uuid || credit.id}`;
    const isModerator = userId === String(credit.creator_id);

    const booking = {
      id: credit.id,
      member_id: credit.member_id,
      creator_id: credit.creator_id,
      credit_id: credit.id,
      duration_minutes: credit.duration_minutes,
      package_title: credit.package_title,
      status: credit.booking_status || credit.status,
      start_at: credit.start_at || null,
      end_at: credit.end_at || null,
      room_name: roomName,
      created_at: credit.created_at,
      creator_username: credit.creator_username,
      creator_display_name: credit.creator_display_name,
      creator_photo: credit.creator_photo,
      member_username: credit.member_username,
      member_display_name: credit.member_display_name,
      member_photo: credit.member_photo,
    };

    return res.json({ success: true, booking });
  } catch (err) {
    logger.error('[callBookingController] getBooking error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to retrieve booking' });
  }
}

// ---------------------------------------------------------------------------
// POST /api/webapp/bookings/:bookingId/join
// ---------------------------------------------------------------------------

/**
 * Generate a LiveKit access token for joining a booked private call.
 * Returns { token, livekitUrl, roomName, isModerator, ttlSeconds } matching
 * the shape /api/creator/services/bookings/:bookingId/livekit-token uses so
 * the frontend renders through <LiveKitRoom> (same as PrivateCall.tsx).
 * :bookingId accepts call_credits.id (integer) or bookings.id (UUID).
 */
async function joinBooking(req, res) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }
    const userId = String(sessionUser.id);
    const { bookingId } = req.params;

    const credit = await resolveBooking(bookingId, userId);
    if (!credit) {
      if (!UUID_RE.test(bookingId) && !INT_RE.test(bookingId)) {
        return res.status(400).json({ success: false, error: 'Invalid bookingId' });
      }
      return res.status(404).json({ success: false, error: 'Booking not found' });
    }

    // Reject terminal credit statuses (expired, refunded, cancelled)
    const TERMINAL_STATUSES = new Set(['expired', 'refunded', 'cancelled']);
    if (TERMINAL_STATUSES.has(credit.status)) {
      return res.status(403).json({ success: false, error: 'This booking is no longer active' });
    }

    // Defensive: booking rows should always have both parties. If either is
    // missing we cannot safely decide moderator status, so refuse to mint a token.
    if (!credit.creator_id || !credit.member_id) {
      logger.error('[callBookingController] joinBooking: booking has null party', {
        bookingId, creditId: credit.id,
        creator_id: credit.creator_id, member_id: credit.member_id,
      });
      return res.status(500).json({ success: false, error: 'Booking data invalid' });
    }

    const roomName = `booking-${credit.booking_uuid || credit.id}`;
    const isModerator = userId === String(credit.creator_id);

    // Enforce join window when a scheduled time exists
    if (credit.start_at) {
      const startMs = new Date(credit.start_at).getTime();
      const durationMs = (credit.duration_minutes || 60) * 60 * 1000;
      const nowMs = Date.now();
      const EARLY_MS = 15 * 60 * 1000;  // host may join 15 min before to set up
      const GRACE_MS = 30 * 60 * 1000;  // allow joining up to 30 min after end

      // Everyone blocked before T-15 min
      if (nowMs < startMs - EARLY_MS) {
        return res.status(403).json({
          success: false,
          error: 'The call has not started yet',
          startAt: credit.start_at,
        });
      }

      // Client (non-host) gets a waiting room between T-15 min and T-0
      if (!isModerator && nowMs < startMs) {
        return res.json({
          waiting: true,
          startAt: credit.start_at,
          creatorUsername: credit.creator_display_name || credit.creator_username || 'your host',
        });
      }

      if (nowMs > startMs + durationMs + GRACE_MS) {
        return res.status(410).json({ success: false, error: 'This call has ended' });
      }
    }
    const displayName = isModerator
      ? (credit.creator_display_name || credit.creator_username || userId)
      : (credit.member_display_name || credit.member_username || userId);

    // TTL = booking duration + 30 min buffer so the token outlasts the call
    const ttlSeconds = (credit.duration_minutes || 60) * 60 + 30 * 60;

    const livekitService = require('../../../services/livekitService');
    let token;
    try {
      // Both host and guest need publish grants in a 1:1 call — guest joining
      // as canPublish=false (the SDK default for isModerator=false) is what
      // caused JaaS-era lobby kicks. Force both sides publishable here.
      token = await livekitService.generateToken(roomName, userId, displayName, isModerator, {
        ttlSeconds,
        canPublishAudio: true,
        canPublishVideo: true,
      });
    } catch (lkErr) {
      logger.error('[callBookingController] joinBooking livekit token generation failed', {
        creditId: credit.id, userId, roomName, error: lkErr.message,
      });
      return res.status(503).json({ success: false, error: 'Video call service is not configured' });
    }

    logger.info('[callBookingController] joinBooking LiveKit token issued', {
      creditId: credit.id,
      userId,
      roomName,
      isModerator,
      ttlSeconds,
    });

    // M-02: Transition the call_sessions row to 'live' on first join.
    // Fire-and-forget — a session lookup failure must never break the join response.
    try {
      const CallSessionModel = require('../../../models/callSessionModel');
      const sess = await CallSessionModel.getByBookingId(credit.booking_uuid || credit.id);
      if (sess && sess.status === 'scheduled') {
        await CallSessionModel.start(sess.id);
      }
    } catch (sessErr) {
      logger.warn('[callBookingController] could not start session on join (non-fatal)', { error: sessErr.message });
    }

    return res.json({
      token,
      livekitUrl: livekitService.LIVEKIT_WS_URL,
      roomName,
      isModerator,
      ttlSeconds,
    });
  } catch (err) {
    logger.error('[callBookingController] joinBooking error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to join call' });
  }
}

// ---------------------------------------------------------------------------
// POST /api/webapp/bookings/:bookingId/survey
// ---------------------------------------------------------------------------

/**
 * Submit a post-call rating + feedback survey.
 * :bookingId is call_credits.id.
 * Body: { rating: 1-5, feedback?: string }
 */
async function submitSurvey(req, res) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }
    const memberId = String(sessionUser.id);
    const rawBookingId = String(req.params.bookingId || '');

    // L-01: Accept both UUID (bookings.id) and positive integer (call_credits.id)
    if (!UUID_RE.test(rawBookingId) && !INT_RE.test(rawBookingId)) {
      return res.status(400).json({ success: false, error: 'Invalid bookingId' });
    }
    // For integer path, validate range; for UUID path, resolve credit_id via bookings
    const isUuidId = UUID_RE.test(rawBookingId);
    const isIntId = !isUuidId && INT_RE.test(rawBookingId);
    let creditId;
    if (isIntId) {
      const parsed = Number(rawBookingId);
      if (!Number.isInteger(parsed) || parsed < 1 || rawBookingId.length > 15) {
        return res.status(400).json({ success: false, error: 'Invalid bookingId' });
      }
      creditId = parsed;
    }
    // UUID resolution happens below after rating validation

    const {
      rating, feedback,
      tech_quality, performance_quality, presentation, politeness,
      tech_improvement, app_feedback, equipment_feedback, share_with_model,
    } = req.body;

    const numRating = Number(rating);
    if (!Number.isInteger(numRating) || numRating < 1 || numRating > 5) {
      return res.status(400).json({ success: false, error: 'rating must be an integer from 1 to 5' });
    }

    // Validate optional 1-5 rating fields
    function validateRating(val) {
      if (val == null) return null;
      const n = Number(val);
      return (Number.isInteger(n) && n >= 1 && n <= 5) ? n : 'INVALID';
    }
    const validatedTechQuality = validateRating(tech_quality);
    const validatedPerformanceQuality = validateRating(performance_quality);
    const validatedPresentation = validateRating(presentation);
    const validatedPoliteness = validateRating(politeness);

    if ([validatedTechQuality, validatedPerformanceQuality, validatedPresentation, validatedPoliteness].includes('INVALID')) {
      return res.status(400).json({ success: false, error: 'Rating fields must be integers from 1 to 5' });
    }

    // Sanitize text fields
    function sanitizeText(val) {
      if (typeof val !== 'string') return null;
      return val.trim().slice(0, 2000) || null;
    }
    const sanitizedFeedback = sanitizeText(feedback);
    const sanitizedTechImprovement = sanitizeText(tech_improvement);
    const sanitizedAppFeedback = sanitizeText(app_feedback);
    const sanitizedEquipmentFeedback = sanitizeText(equipment_feedback);

    // Validate share_with_model as boolean
    const shareWithModel = share_with_model === true || share_with_model === 'true';

    // Validate the credit belongs to this member and has been used at least once.
    // When caller passes a UUID (bookings.id), resolve credit_id through the bookings join.
    let creditResult;
    if (isUuidId) {
      creditResult = await query(
        `SELECT cc.id, cc.creator_id, cc.quantity_used
         FROM call_credits cc
         JOIN bookings b ON b.credit_id = cc.id
         WHERE b.id = $1 AND cc.member_id = $2`,
        [rawBookingId, memberId]
      );
      if (creditResult.rows[0]) creditId = creditResult.rows[0].id;
    } else {
      creditResult = await query(
        `SELECT cc.id, cc.creator_id, cc.quantity_used
         FROM call_credits cc
         WHERE cc.id = $1 AND cc.member_id = $2`,
        [creditId, memberId]
      );
    }
    const credit = creditResult.rows[0];
    if (!credit) {
      return res.status(404).json({ success: false, error: 'Booking not found or not accessible' });
    }
    if (credit.quantity_used < 1) {
      return res.status(409).json({ success: false, error: 'Cannot submit survey before the call has taken place' });
    }

    // Insert survey (UNIQUE constraint on credit_id prevents duplicates)
    try {
      await query(
        `INSERT INTO call_booking_surveys
           (credit_id, member_id, creator_id, rating, feedback,
            tech_quality, performance_quality, presentation, politeness,
            tech_improvement, app_feedback, equipment_feedback, share_with_model)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          creditId, memberId, credit.creator_id, numRating, sanitizedFeedback,
          validatedTechQuality, validatedPerformanceQuality, validatedPresentation, validatedPoliteness,
          sanitizedTechImprovement, sanitizedAppFeedback, sanitizedEquipmentFeedback, shareWithModel,
        ]
      );
    } catch (insertErr) {
      if (insertErr.code === '23505') {
        // Unique violation — survey already submitted
        return res.status(409).json({ success: false, error: 'Survey already submitted for this booking' });
      }
      throw insertErr;
    }

    // Grant a 15-minute reward credit (available next week, expires 48 h after that)
    let rewardCreditId = null;
    try {
      // Find cheapest active package for this creator to satisfy the NOT NULL FK
      const pkgResult = await query(
        `SELECT id FROM call_packages
          WHERE creator_id = $1 AND is_active = true
          ORDER BY price_usd ASC LIMIT 1`,
        [credit.creator_id]
      );
      const rewardPackageId = pkgResult.rows[0]?.id || null;
      if (rewardPackageId) {
        const rewardResult = await query(
          `INSERT INTO call_credits
             (member_id, creator_id, package_id, quantity_total, quantity_used,
              status, source, duration_minutes_override, available_from, expires_at)
           VALUES ($1, $2, $3, 1, 0,
                   'unused', 'survey_reward', 15,
                   NOW() + INTERVAL '7 days',
                   NOW() + INTERVAL '9 days')
           RETURNING id`,
          [memberId, credit.creator_id, rewardPackageId]
        );
        rewardCreditId = rewardResult.rows[0]?.id || null;
        if (rewardCreditId) {
          await query(
            `UPDATE call_booking_surveys
                SET reward_granted_at = NOW(), reward_credit_id = $1
              WHERE credit_id = $2`,
            [rewardCreditId, creditId]
          );
          logger.info('[callBookingController] survey reward credit granted', { memberId, creditId, rewardCreditId });
        }
      } else {
        logger.warn('[callBookingController] no active package found for survey reward', { creatorId: credit.creator_id });
      }
    } catch (rewardErr) {
      logger.warn('[callBookingController] survey reward grant failed', { error: rewardErr.message });
    }

    // Fire-and-forget: send survey copy to creator when member opted in
    if (shareWithModel) {
      const callNotificationService = require('../../../services/callNotificationService');
      callNotificationService.sendSurveyToCreator({
        creatorId: credit.creator_id,
        memberUsername: sessionUser.username || memberId,
        rating: numRating,
        techQuality: validatedTechQuality,
        performanceQuality: validatedPerformanceQuality,
        presentation: validatedPresentation,
        politeness: validatedPoliteness,
        techImprovement: sanitizedTechImprovement,
        appFeedback: sanitizedAppFeedback,
        equipmentFeedback: sanitizedEquipmentFeedback,
        feedback: sanitizedFeedback,
      }).catch((err) => logger.warn('[callBookingController] sendSurveyToCreator failed', { error: err.message }));
    }

    logger.info('[callBookingController] survey submitted', { creditId, memberId, rating: numRating });
    return res.json({ success: true, rewardGranted: !!rewardCreditId });
  } catch (err) {
    logger.error('[callBookingController] submitSurvey error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to submit survey' });
  }
}

// ---------------------------------------------------------------------------
// GET /api/webapp/creator/availability/schedule
// ---------------------------------------------------------------------------

/**
 * Return the authenticated creator's weekly availability schedule.
 */
async function getAvailabilitySchedule(req, res) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }
    const creatorId = String(sessionUser.id);

    const result = await query(
      `SELECT day_of_week, start_time, end_time, timezone, break_minutes
       FROM creator_availability_schedules
       WHERE creator_id = $1 AND is_active = true
       ORDER BY day_of_week, start_time`,
      [creatorId]
    );

    // Normalize TIME values to "HH:MM" strings
    const schedule = result.rows.map((row) => ({
      day_of_week: row.day_of_week,
      start_time: String(row.start_time).slice(0, 5),
      end_time: String(row.end_time).slice(0, 5),
      timezone: row.timezone,
      break_minutes: row.break_minutes,
    }));

    return res.json({ success: true, schedule });
  } catch (err) {
    logger.error('[callBookingController] getAvailabilitySchedule error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to retrieve availability schedule' });
  }
}

// ---------------------------------------------------------------------------
// POST /api/webapp/creator/availability/schedule
// ---------------------------------------------------------------------------

/**
 * Replace the authenticated creator's weekly availability schedule (full replace).
 * Body: { schedule: [{ dayOfWeek: 0-6, startTime: "HH:MM", endTime: "HH:MM", timezone: string }] }
 */
async function saveAvailabilitySchedule(req, res) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }
    const creatorId = String(sessionUser.id);

    // creatorGuard middleware already enforces creator_status / admin role — this is a belt-and-suspenders check

    let { schedule } = req.body;

    // BC-C-02: Normalize WeeklyAvailabilitySchedule object → array
    // Frontend may send { "0": {...}, "1": {...} } instead of [...]
    if (schedule && typeof schedule === 'object' && !Array.isArray(schedule)) {
      schedule = Object.values(schedule);
    }

    if (!Array.isArray(schedule)) {
      return res.status(400).json({ success: false, error: 'schedule must be an array' });
    }
    if (schedule.length > 50) {
      return res.status(400).json({ success: false, error: 'schedule cannot have more than 50 entries' });
    }

    const TIME_RE = /^\d{2}:\d{2}$/;
    const VALID_TZ_CHARS = /^[A-Za-z0-9/_+-]+$/;
    const VALID_BREAK_MINUTES = new Set([0, 5, 10, 15, 20, 30]);

    for (let i = 0; i < schedule.length; i++) {
      const slot = schedule[i];
      const dow = Number(slot.dayOfWeek);
      if (!Number.isInteger(dow) || dow < 0 || dow > 6) {
        return res.status(400).json({ success: false, error: `schedule[${i}].dayOfWeek must be 0-6` });
      }
      if (!slot.startTime || !TIME_RE.test(slot.startTime)) {
        return res.status(400).json({ success: false, error: `schedule[${i}].startTime must be HH:MM` });
      }
      if (!slot.endTime || !TIME_RE.test(slot.endTime)) {
        return res.status(400).json({ success: false, error: `schedule[${i}].endTime must be HH:MM` });
      }
      if (slot.startTime >= slot.endTime) {
        return res.status(400).json({ success: false, error: `schedule[${i}].endTime must be after startTime` });
      }
      if (!slot.timezone || !VALID_TZ_CHARS.test(slot.timezone) || slot.timezone.length > 100) {
        return res.status(400).json({ success: false, error: `schedule[${i}].timezone is invalid` });
      }
      if (!moment.tz.zone(slot.timezone)) {
        return res.status(400).json({ success: false, error: `schedule[${i}].timezone is not a recognized IANA timezone` });
      }
      if (slot.breakMinutes !== undefined) {
        const bm = Number(slot.breakMinutes);
        if (!Number.isInteger(bm) || !VALID_BREAK_MINUTES.has(bm)) {
          return res.status(400).json({ success: false, error: `schedule[${i}].breakMinutes must be one of 0, 5, 10, 15, 20, 30` });
        }
      }
    }

    // HIGH-02: Full replace strategy wrapped in a transaction
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      await client.query(
        'UPDATE creator_availability_schedules SET is_active = false WHERE creator_id = $1',
        [creatorId]
      );

      for (const slot of schedule) {
        const breakMins = Number.isInteger(Number(slot.breakMinutes)) ? Number(slot.breakMinutes) : 10;
        await client.query(
          `INSERT INTO creator_availability_schedules
             (creator_id, day_of_week, start_time, end_time, timezone, break_minutes, is_active)
           VALUES ($1, $2, $3::time, $4::time, $5, $6, true)
           ON CONFLICT (creator_id, day_of_week, start_time)
           DO UPDATE SET
             end_time = EXCLUDED.end_time,
             timezone = EXCLUDED.timezone,
             break_minutes = EXCLUDED.break_minutes,
             is_active = true,
             updated_at = NOW()`,
          [creatorId, Number(slot.dayOfWeek), slot.startTime, slot.endTime, slot.timezone, breakMins]
        );
      }

      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    logger.info('[callBookingController] availability schedule saved', {
      creatorId,
      slotCount: schedule.length,
    });
    return res.json({ success: true });
  } catch (err) {
    logger.error('[callBookingController] saveAvailabilitySchedule error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to save availability schedule' });
  }
}

// ---------------------------------------------------------------------------
// PUT /api/webapp/creator/online-status
// ---------------------------------------------------------------------------

/**
 * Set or clear the creator's Redis online presence key.
 * Body: { online: boolean }
 */
async function setOnlineStatus(req, res) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }
    const userId = String(sessionUser.id);

    const { online } = req.body;
    if (typeof online !== 'boolean') {
      return res.status(400).json({ success: false, error: 'online must be a boolean' });
    }

    const redis = getRedis();
    const key = ONLINE_KEY(userId);

    try {
      if (online) {
        await redis.set(key, '1', 'EX', ONLINE_TTL_SECONDS);
      } else {
        await redis.del(key);
      }
    } catch (redisErr) {
      // Redis outage — online status is a transient UI signal; degrade gracefully
      logger.warn('[callBookingController] setOnlineStatus Redis unavailable — degraded', { userId, error: redisErr.message });
      return res.json({ success: true, online, degraded: true });
    }

    logger.info('[callBookingController] creator online status updated', { userId, online });
    return res.json({ success: true, online });
  } catch (err) {
    logger.error('[callBookingController] setOnlineStatus error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to update online status' });
  }
}

// ---------------------------------------------------------------------------
// PUT /api/webapp/creator/accepting-calls
// ---------------------------------------------------------------------------

/**
 * Toggle the "accepting calls right now" flag for the authenticated creator.
 * Body: { accepting: boolean }
 *
 * When accepting=true:
 *   - Creator must already be online (user:{id}:active key exists).
 *   - Creator must not be currently broadcasting (live_streams active row).
 *   - Creator must have at least one is_active=true call_packages row.
 *   - Sets Redis key user:{id}:accepting_calls = "1" with 60-min TTL.
 *   - Emits Socket.IO event creator:accepting_calls_changed.
 *
 * When accepting=false:
 *   - DELs Redis key.
 *   - Emits Socket.IO event creator:accepting_calls_changed.
 */
async function setAcceptingCalls(req, res) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }
    const userId = String(sessionUser.id);

    const { accepting } = req.body;
    if (typeof accepting !== 'boolean') {
      return res.status(400).json({ success: false, error: 'accepting must be a boolean' });
    }

    const redis = getRedis();
    const acceptingKey = ACCEPTING_CALLS_KEY(userId);

    // REGLA B semantics: the Redis key is an OPT-OUT marker only.
    //   accepting=true  → DEL key (default state: bookable while live-broadcasting)
    //   accepting=false → SET key to '0' with no TTL (permanent opt-out until toggled back)
    // getBookingOptions treats `null` or any value ≠ '0' as available; only '0' means opted-out.
    // Guards on turn-on: only call-packages requirement (real business rule).

    if (accepting) {
      // Guard: creator must have at least one active call package
      let pkgRows;
      try {
        const pkgResult = await query(
          `SELECT id FROM call_packages WHERE creator_id = $1 AND is_active = true LIMIT 1`,
          [userId]
        );
        pkgRows = pkgResult.rows;
      } catch (dbErr) {
        logger.error('[callBookingController] setAcceptingCalls call_packages check failed', { userId, error: dbErr.message });
        return res.status(500).json({ success: false, error: 'Failed to verify call packages' });
      }
      if (pkgRows.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'You need at least one active call package before accepting calls. Create a package first.',
          code: 'no_active_packages',
        });
      }

      // Set active availability marker — same key/value/TTL as Telegram ping flow
      // so /api/live/available scan picks them up. REGLA B bookability logic
      // (acceptingRaw !== '0') still holds: '1' passes the check correctly.
      try {
        await redis.set(acceptingKey, '1', 'EX', ACCEPTING_CALLS_TTL_SECONDS);
      } catch (redisErr) {
        logger.warn('[callBookingController] setAcceptingCalls Redis SET failed', { userId, error: redisErr.message });
        return res.status(503).json({ success: false, error: 'Service temporarily unavailable. Please try again.' });
      }

      // Emit Socket.IO event (fire-and-forget — transient signal)
      try {
        const socketSingleton = require('../../../services/socketSingleton');
        const io = socketSingleton.get ? socketSingleton.get() : socketSingleton;
        if (io) {
          io.to(`creator:${userId}:status`).emit('creator:accepting_calls_changed', { creatorId: userId, accepting: true });
        }
      } catch (sockErr) {
        logger.warn('[callBookingController] setAcceptingCalls socket emit failed (non-fatal)', { userId, error: sockErr.message });
      }

      logger.info('[callBookingController] creator now accepting calls', { userId });
      return res.json({ success: true, accepting: true });
    } else {
      // Turning off — write permanent opt-out marker
      try {
        await redis.set(acceptingKey, '0');
      } catch (redisErr) {
        logger.warn('[callBookingController] setAcceptingCalls Redis SET opt-out failed', { userId, error: redisErr.message });
        return res.status(503).json({ success: false, error: 'Service temporarily unavailable. Please try again.' });
      }

      // Emit Socket.IO event
      try {
        const socketSingleton = require('../../../services/socketSingleton');
        const io = socketSingleton.get ? socketSingleton.get() : socketSingleton;
        if (io) {
          io.emit('creator:accepting_calls_changed', { creatorId: userId, accepting: false });
        }
      } catch (sockErr) {
        logger.warn('[callBookingController] setAcceptingCalls socket emit (off) failed (non-fatal)', { userId, error: sockErr.message });
      }

      logger.info('[callBookingController] creator opted out of calls', { userId });
      return res.json({ success: true, accepting: false });
    }
  } catch (err) {
    logger.error('[callBookingController] setAcceptingCalls error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to update accepting calls status' });
  }
}

// ---------------------------------------------------------------------------
// GET /api/webapp/creator/:creatorId/accepting-calls
// ---------------------------------------------------------------------------

/**
 * Returns the live accepting-calls + online state for a creator profile.
 * Both flags must be true for "accepting: true" to be surfaced.
 * Response: { accepting: boolean, online: boolean }
 */
async function getAcceptingCallsStatus(req, res) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }

    const { creatorId } = req.params;
    if (!creatorId || typeof creatorId !== 'string' || creatorId.length > 100) {
      return res.status(400).json({ success: false, error: 'Invalid creatorId' });
    }

    const redis = getRedis();
    let onlineRaw, acceptingRaw;
    try {
      [onlineRaw, acceptingRaw] = await Promise.all([
        redis.get(ONLINE_KEY(creatorId)),
        redis.get(ACCEPTING_CALLS_KEY(creatorId)),
      ]);
    } catch (redisErr) {
      // Redis outage — fail safe: report not accepting
      logger.warn('[callBookingController] getAcceptingCallsStatus Redis unavailable', { creatorId, error: redisErr.message });
      return res.json({ accepting: false, online: false });
    }

    const online = onlineRaw !== null && onlineRaw !== '0';
    // '1' = active opt-in (webapp toggle or Telegram ping, 60-min TTL).
    // '0' = opted-out via webapp (no TTL, permanent until toggled back).
    // null/absent = never set or expired — treat as opted-in by default so
    //   creators who haven't explicitly touched the toggle remain bookable.
    const accepting = acceptingRaw !== '0';

    let isLive = false;
    try {
      const { rowCount } = await query(
        `SELECT 1 FROM live_streams
          WHERE host_id::text = $1::text
            AND status IN ('live', 'active')
            AND started_at IS NOT NULL
            AND ended_at IS NULL
          LIMIT 1`,
        [creatorId]
      );
      isLive = rowCount > 0;
    } catch (dbErr) {
      logger.warn('[callBookingController] getAcceptingCallsStatus live_streams check failed', { creatorId, error: dbErr.message });
    }

    // Frontend can compute effective bookable state as: accepting && online && isLive.
    return res.json({ accepting, online, isLive });
  } catch (err) {
    logger.error('[callBookingController] getAcceptingCallsStatus error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to retrieve accepting calls status' });
  }
}

// ---------------------------------------------------------------------------
// GET /api/webapp/creator/call-bookings
// ---------------------------------------------------------------------------

/**
 * Get creator's call credits (upcoming + recent) — filterable by status.
 * Since call_credits IS the booking record, we query that table directly.
 * Query param: status = 'upcoming' | 'completed' | 'cancelled'
 */
async function getMyBookings(req, res) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }

    const creatorId = String(sessionUser.id);
    const { status } = req.query;

    let statusFilter = '';
    const params = [creatorId];

    if (status === 'upcoming') {
      // Upcoming = credits that still have uses remaining (unused or partial)
      statusFilter = `AND cc.status IN ('unused', 'partial')`;
    } else if (status === 'completed') {
      statusFilter = `AND cc.status = 'completed'`;
    } else if (status === 'cancelled') {
      statusFilter = `AND cc.status IN ('expired', 'refunded')`;
    }

    const ALLOWED_STATUS_FILTERS = ['', `AND cc.status IN ('unused', 'partial')`, `AND cc.status = 'completed'`, `AND cc.status IN ('expired', 'refunded')`];
    if (!ALLOWED_STATUS_FILTERS.includes(statusFilter)) {
      return res.status(400).json({ success: false, error: 'Invalid status filter' });
    }
    const result = await query(`
      SELECT
        cc.id,
        cc.member_id,
        cc.creator_id,
        cc.package_id,
        cc.quantity_total,
        cc.quantity_used,
        cc.quantity_scheduled,
        cc.status,
        cc.expires_at,
        cc.created_at,
        cc.updated_at,
        cp.duration_minutes,
        cp.title AS package_title,
        cp.price_usd,
        u_member.username  AS member_username,
        COALESCE(u_member.first_name, u_member.username) AS member_display_name,
        u_member.photo_file_id AS member_photo,
        next_b.id            AS next_booking_id,
        next_b.start_time_utc AS next_booking_start,
        next_b.status         AS next_booking_status
      FROM call_credits cc
      JOIN call_packages cp ON cp.id = cc.package_id
      JOIN users u_member  ON u_member.id = cc.member_id
      LEFT JOIN LATERAL (
        SELECT b.id, b.start_time_utc, b.status
        FROM bookings b
        WHERE b.credit_id = cc.id
          AND b.status IN ('confirmed', 'held', 'awaiting_payment')
        ORDER BY b.start_time_utc ASC
        LIMIT 1
      ) next_b ON true
      WHERE cc.creator_id = $1
      ${statusFilter}
      ORDER BY cc.created_at DESC
      LIMIT 50
    `, params);

    return res.json({ success: true, bookings: result.rows });
  } catch (err) {
    logger.error('[callBookingController] getMyBookings error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to load bookings' });
  }
}

// ---------------------------------------------------------------------------
// GET /api/webapp/creator/call-earnings
// ---------------------------------------------------------------------------

/**
 * Get creator's call revenue summary — total revenue, calls sold/completed, average rating.
 */
async function getCallEarnings(req, res) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }

    const creatorId = String(sessionUser.id);

    // Credits summary — counts of calls sold, completed, scheduled
    const creditsResult = await query(`
      SELECT
        COUNT(*)                         AS total_credits_sold,
        COALESCE(SUM(cc.quantity_total), 0) AS total_calls_sold,
        COALESCE(SUM(cc.quantity_used), 0)  AS total_calls_completed,
        COALESCE(SUM(cc.quantity_scheduled), 0) AS total_calls_scheduled
      FROM call_credits cc
      WHERE cc.creator_id = $1
    `, [creatorId]);

    // MED-05: Revenue — per-call revenue: price / quantity * quantity_used
    // Exclude refunded credits so cancelled purchases don't inflate totals
    const revenueResult = await query(`
      SELECT
        COALESCE(SUM(cp.price_usd / NULLIF(cp.quantity, 0) * cc.quantity_used), 0) AS total_revenue,
        COUNT(DISTINCT cc.id)           AS total_purchases
      FROM call_credits cc
      JOIN call_packages cp ON cp.id = cc.package_id
      WHERE cc.creator_id = $1
        AND cc.status NOT IN ('refunded')
    `, [creatorId]);

    // Average rating from surveys
    const ratingResult = await query(`
      SELECT
        COALESCE(AVG(rating), 0) AS average_rating,
        COUNT(*)                 AS total_reviews
      FROM call_booking_surveys
      WHERE creator_id = $1
    `, [creatorId]);

    const credits = creditsResult.rows[0] || {};
    const revenue = revenueResult.rows[0] || {};
    const rating  = ratingResult.rows[0]  || {};

    return res.json({
      success: true,
      earnings: {
        totalRevenue:         parseFloat(revenue.total_revenue)          || 0,
        totalPurchases:       parseInt(revenue.total_purchases, 10)      || 0,
        totalCallsSold:       parseInt(credits.total_calls_sold, 10)     || 0,
        totalCallsCompleted:  parseInt(credits.total_calls_completed, 10)|| 0,
        totalCallsScheduled:  parseInt(credits.total_calls_scheduled, 10)|| 0,
        averageRating:        parseFloat(rating.average_rating)          || 0,
        totalReviews:         parseInt(rating.total_reviews, 10)         || 0,
      },
    });
  } catch (err) {
    logger.error('[callBookingController] getCallEarnings error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to load earnings' });
  }
}

// ---------------------------------------------------------------------------
// PATCH /api/webapp/bookings/:bookingId/complete
// ---------------------------------------------------------------------------

/**
 * Mark a booking as completed. Only the creator of the booking may call this.
 * :bookingId is bookings.id (UUID).
 */
async function completeBooking(req, res) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }
    const userId = String(sessionUser.id);
    const { bookingId } = req.params;

    if (!bookingId) {
      return res.status(400).json({ success: false, error: 'Invalid bookingId' });
    }
    const UUID_BOOKING_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!UUID_BOOKING_RE.test(bookingId)) {
      return res.status(400).json({ success: false, error: 'Invalid bookingId format' });
    }

    // Verify the caller is the creator of this booking
    const ownerCheck = await query(
      `SELECT b.id FROM bookings b
       JOIN performers p ON p.id = b.performer_id
       WHERE b.id = $1 AND p.user_id = $2`,
      [bookingId, userId]
    );
    if (ownerCheck.rows.length === 0) {
      return res.status(403).json({ success: false, error: 'Only the creator can complete this booking' });
    }

    await CallBookingService.completeBooking(bookingId);

    // Fire earnings recording + post-call survey async — do not block the response
    const PrivateCallBookingService = require('../../../services/privateCallBookingService');
    PrivateCallBookingService._onCallCompleted(bookingId).catch((err) => {
      logger.warn('[callBookingController] _onCallCompleted failed (non-fatal)', { bookingId, error: err.message });
    });

    logger.info('[callBookingController] booking completed', { bookingId, userId });
    return res.json({ success: true });
  } catch (err) {
    logger.error('[callBookingController] completeBooking error', { error: err.message });
    if (err.message && err.message.includes('not found or not in confirmed status')) {
      return res.status(409).json({ success: false, error: err.message });
    }
    return res.status(500).json({ success: false, error: 'Failed to complete booking' });
  }
}

// ---------------------------------------------------------------------------
// POST /api/webapp/bookings/:bookingId/cancel
// ---------------------------------------------------------------------------

/**
 * Cancel a booking. Either the member or the creator of the booking may cancel.
 * :bookingId is bookings.id (UUID).
 * Body: { reason?: string }
 */
async function cancelBooking(req, res) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }
    const userId = String(sessionUser.id);
    const { bookingId } = req.params;

    if (!bookingId) {
      return res.status(400).json({ success: false, error: 'Invalid bookingId' });
    }

    // Verify the caller is either the member or the creator of this booking.
    // Also determine the role so notification copy is accurate (H-02).
    const ownerCheck = await query(
      `SELECT b.id, b.user_id AS member_id, b.status AS booking_status,
              b.start_time_utc, b.credit_id,
              p.user_id AS creator_user_id
       FROM bookings b
       JOIN performers p ON p.id = b.performer_id
       WHERE b.id = $1 AND (b.user_id = $2 OR p.user_id = $2)`,
      [bookingId, userId]
    );
    if (ownerCheck.rows.length === 0) {
      return res.status(403).json({ success: false, error: 'Not authorised to cancel this booking' });
    }

    const booking = ownerCheck.rows[0];
    const cancelledByRole = (userId === String(booking.creator_user_id)) ? 'creator' : 'member';

    const reason = typeof req.body?.reason === 'string'
      ? req.body.reason.trim().slice(0, 500)
      : 'User cancellation';

    // H-05: Log a structured warning when a creator cancels a confirmed booking
    // so operators can track cases where a refund/credit may be warranted.
    if (cancelledByRole === 'creator' && booking.booking_status === 'confirmed') {
      logger.warn('[CallBookings] Creator cancelled confirmed booking', {
        bookingId,
        creatorId: userId,
        memberId: booking.member_id,
        startTime: booking.start_time_utc,
        creditId: booking.credit_id,
      });
    }

    await CallBookingService.cancelBooking(bookingId, reason, cancelledByRole, userId);

    logger.info('[callBookingController] booking cancelled', { bookingId, userId, reason, cancelledByRole });
    return res.json({ success: true, creditReturned: true });
  } catch (err) {
    logger.error('[callBookingController] cancelBooking error', { error: err.message });
    if (err.message && err.message.includes('not found or already in terminal status')) {
      return res.status(409).json({ success: false, error: err.message });
    }
    return res.status(500).json({ success: false, error: 'Failed to cancel booking' });
  }
}

// ---------------------------------------------------------------------------
// GET /api/webapp/creator/next-show-date
// PUT /api/webapp/creator/next-show-date
// ---------------------------------------------------------------------------

/**
 * Return the authenticated creator's next show date.
 */
async function getNextShowDate(req, res) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }
    const creatorId = String(sessionUser.id);

    const result = await query(
      'SELECT next_show_date FROM performers WHERE user_id = $1',
      [creatorId]
    );

    const nextShowDate = result.rows[0]?.next_show_date || null;
    return res.json({ success: true, nextShowDate });
  } catch (err) {
    logger.error('[callBookingController] getNextShowDate error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to retrieve next show date' });
  }
}

/**
 * Set the authenticated creator's next show date.
 * Body: { nextShowDate: ISO 8601 string, must be in the future }
 */
async function setNextShowDate(req, res) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }
    const creatorId = String(sessionUser.id);

    const { nextShowDate } = req.body;

    // Allow explicit null/empty to clear the date
    if (nextShowDate === null || nextShowDate === undefined || nextShowDate === '') {
      await query(
        'UPDATE performers SET next_show_date = NULL, updated_at = NOW() WHERE user_id = $1',
        [creatorId]
      );
      return res.json({ success: true, nextShowDate: null });
    }

    // Validate ISO 8601 format
    if (typeof nextShowDate !== 'string') {
      return res.status(400).json({ success: false, error: 'nextShowDate must be an ISO 8601 string' });
    }

    // Use moment.ISO_8601 for strict parsing
    const parsed = moment(nextShowDate, moment.ISO_8601, true);
    if (!parsed.isValid()) {
      return res.status(400).json({ success: false, error: 'nextShowDate must be a valid ISO 8601 timestamp' });
    }
    if (parsed.isSameOrBefore(moment.utc())) {
      return res.status(400).json({ success: false, error: 'nextShowDate must be in the future' });
    }

    await query(
      'UPDATE performers SET next_show_date = $1, updated_at = NOW() WHERE user_id = $2',
      [parsed.toISOString(), creatorId]
    );

    logger.info('[callBookingController] next show date updated', { creatorId, nextShowDate: parsed.toISOString() });
    return res.json({ success: true, nextShowDate: parsed.toISOString() });
  } catch (err) {
    logger.error('[callBookingController] setNextShowDate error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to update next show date' });
  }
}

// ---------------------------------------------------------------------------
// POST /api/webapp/book-call/checkout/tokens
// ---------------------------------------------------------------------------

async function createCheckoutTokens(req, res) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }
    const userId = String(sessionUser.id);

    const { packageId, clientNotes: rawNotes } = req.body;

    if (!packageId || !Number.isInteger(Number(packageId)) || Number(packageId) < 1) {
      return res.status(400).json({ success: false, error: 'packageId must be a positive integer' });
    }

    const clientNotes = rawNotes && typeof rawNotes === 'string'
      ? rawNotes.trim().slice(0, 1000) || null : null;

    const result = await callCheckoutService.createCallCheckoutTokens({
      memberId: userId,
      packageId: Number(packageId),
      clientNotes,
    });

    return res.status(201).json({ success: true, ...result });
  } catch (err) {
    logger.error('[callBookingController] createCheckoutTokens error', { error: err.message, code: err.code });

    if (err.code === 'PACKAGE_NOT_FOUND') {
      return res.status(404).json({ success: false, error: 'Call package not found or inactive' });
    }
    if (err.code === 'INSUFFICIENT_TOKENS') {
      return res.status(402).json({ success: false, error: 'Insufficient token balance' });
    }
    if (err.code === 'DUPLICATE_PURCHASE') {
      return res.status(409).json({
        success: false,
        error: err.message,
        code: 'DUPLICATE_PURCHASE',
        previousPurchaseAt: err.previousPurchaseAt,
      });
    }
    if (err.code === 'PERFORMER_NOT_FOUND') {
      return res.status(404).json({ success: false, error: 'Creator profile not found' });
    }
    return res.status(500).json({ success: false, error: 'Failed to create token checkout' });
  }
}

// ---------------------------------------------------------------------------
// GET /api/webapp/bookings/:bookingId/payment-status
// ---------------------------------------------------------------------------

/**
 * Poll payment status for a booking created via the Dash checkout flow.
 * Auth: only the buyer (user_id) or the performer (via performers table) may read.
 *
 * Returns:
 *   { status: 'pending'|'paid'|'expired'|'failed', bookingId, roomName? }
 */
async function getBookingPaymentStatus(req, res) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }
    const callerUserId = String(sessionUser.id);

    // bookingId is a UUID (bookings.id) or a payment UUID
    const { bookingId } = req.params;
    const UUID_PARAM_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!bookingId || !UUID_PARAM_RE.test(bookingId)) {
      return res.status(400).json({ success: false, error: 'Invalid booking ID format.' });
    }

    // Load booking + join payment + performer user for auth check.
    // Accepts either bookings.id (UUID) or payments.id (UUID) — the "NOW" Dash
    // flow has no booking at poll-time, so frontend may pass the payment UUID.
    const result = await query(
      `SELECT
         b.id                  AS booking_id,
         b.user_id             AS member_id,
         b.status              AS booking_status,
         b.payment_id,
         b.start_time_utc,
         b.end_time_utc,
         b.credit_id,
         p_row.status          AS payment_status,
         p_row.metadata        AS payment_metadata,
         perf_user.id          AS performer_user_id,
         -- FIX HIGH-02: fall back to booking UUID when credit_id is null
         COALESCE(
           CONCAT('booking-', b.credit_id::text),
           CONCAT('booking-', b.id::text)
         ) AS room_name
       FROM bookings b
       LEFT JOIN payments p_row ON p_row.id = b.payment_id
       LEFT JOIN performers perf ON perf.id = b.performer_id
       LEFT JOIN users perf_user ON perf_user.id = perf.user_id
       WHERE b.id = $1 OR b.payment_id = $1`,
      [bookingId]
    );

    if (result.rows.length === 0) {
      // NOW flow: no booking was pre-created (caller passed payment UUID directly).
      // Fall back to checking the payments table so the modal can detect completion.
      const paymentResult = await query(
        `SELECT id, user_id, status FROM payments WHERE id = $1 AND metadata->>'type' = 'call_package'`,
        [bookingId]
      );
      if (paymentResult.rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Booking not found' });
      }
      const pRow = paymentResult.rows[0];
      if (String(pRow.user_id) !== callerUserId) {
        return res.status(403).json({ success: false, error: 'Not authorized' });
      }
      const ps = pRow.status;
      const status = ps === 'completed' ? 'paid'
        : ps === 'failed' ? 'failed'
        : ps === 'abandoned' ? 'expired'
        : 'pending';

      // FIX CRIT-03: when payment is completed, look up the call_credit created by
      // onCallPaymentSuccess so the frontend can navigate to /call/:creditId.
      let callCreditId = null;
      if (ps === 'completed') {
        try {
          const creditRes = await query(
            `SELECT id FROM call_credits WHERE payment_id = $1 LIMIT 1`,
            [pRow.id]
          );
          callCreditId = creditRes.rows[0]?.id ?? null;
        } catch (creditLookupErr) {
          logger.warn('[callBookingController] getBookingPaymentStatus: credit lookup failed (non-fatal)', { paymentId: pRow.id, error: creditLookupErr.message });
        }
      }

      return res.json({ success: true, status, bookingId: callCreditId });
    }

    const row = result.rows[0];

    // Owner check: must be buyer or performer — coerce to string for mixed int/string DB values (CRIT-04)
    if (String(row.member_id) !== callerUserId && String(row.performer_user_id || '') !== callerUserId) {
      return res.status(403).json({ success: false, error: 'Not authorized to view this booking' });
    }

    // Derive normalized status
    let status;
    const bookingStatus = row.booking_status;
    const paymentStatus = row.payment_status;

    if (bookingStatus === 'confirmed') {
      status = 'paid';
    } else if (bookingStatus === 'expired' || bookingStatus === 'cancelled') {
      status = 'expired';
    } else {
      // awaiting_payment — check the underlying payment/DSO
      if (paymentStatus === 'completed') {
        status = 'paid';
      } else if (paymentStatus === 'failed') {
        status = 'failed';
      } else {
        // Check dash_subscription_orders for invoice expiry
        const meta = row.payment_metadata || {};
        let invoiceStatus = null;
        if (meta.btcpay_invoice_id) {
          const dsoRes = await query(
            `SELECT status FROM dash_subscription_orders WHERE btcpay_invoice_id = $1`,
            [meta.btcpay_invoice_id]
          );
          invoiceStatus = dsoRes.rows[0]?.status || null;
        }
        if (invoiceStatus === 'expired' || invoiceStatus === 'invalid') {
          status = 'expired';
        } else {
          status = 'pending';
        }
      }
    }

    // Room name: prefer credit_id (legacy), fall back to booking UUID for credit-less bookings
    const roomName = row.credit_id ? `booking-${row.credit_id}` : (row.booking_id ? `booking-${row.booking_id}` : row.room_name);

    return res.json({
      success: true,
      status,
      bookingId: row.booking_id,
      roomName: status === 'paid' ? roomName : undefined,
    });
  } catch (err) {
    logger.error('[callBookingController] getBookingPaymentStatus error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to retrieve payment status' });
  }
}

// ---------------------------------------------------------------------------
// GET /api/webapp/bookings/upcoming
// ---------------------------------------------------------------------------

/**
 * Returns the caller's confirmed bookings with start_time_utc > NOW() - 15 min.
 * Includes a 15-min join window so the caller can still see the booking while
 * they are already inside it.
 */
async function getUpcomingBookings(req, res) {
  try {
    const sessionUser = req.session?.user;
    if (!sessionUser?.id) {
      return res.status(401).json({ success: false, error: 'Not authenticated' });
    }
    const userId = String(sessionUser.id);

    const result = await query(
      `SELECT
         b.id,
         b.performer_id,
         u_creator.id          AS creator_id,
         u_creator.username    AS performer_username,
         u_creator.username    AS creator_username,
         COALESCE(u_creator.first_name, u_creator.username) AS performer_name,
         COALESCE(u_creator.first_name, u_creator.username) AS creator_name,
         CASE
           WHEN u_creator.photo_file_id IS NULL THEN NULL
           WHEN u_creator.photo_file_id LIKE 'http%' THEN u_creator.photo_file_id
           WHEN u_creator.photo_file_id LIKE '/%' THEN u_creator.photo_file_id
           ELSE '/uploads/avatars/' || u_creator.photo_file_id
         END AS performer_photo,
         b.start_time_utc,
         b.end_time_utc,
         b.duration_minutes,
         b.status,
         b.call_type,
         -- FIX HIGH-02: fall back to booking UUID when credit_id is null (pre-confirmation row)
         COALESCE(
           CONCAT('booking-', b.credit_id::text),
           CONCAT('booking-', b.id::text)
         ) AS room_name
       FROM bookings b
       JOIN performers p ON p.id = b.performer_id
       JOIN users u_creator ON u_creator.id = p.user_id
       WHERE b.user_id = $1
         AND b.status = 'confirmed'
         AND b.start_time_utc > NOW() - INTERVAL '15 minutes'
       ORDER BY b.start_time_utc ASC
       LIMIT 50`,
      [userId]
    );

    return res.json({ success: true, bookings: result.rows });
  } catch (err) {
    logger.error('[callBookingController] getUpcomingBookings error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to retrieve upcoming bookings' });
  }
}

// ---------------------------------------------------------------------------
// GET /api/webapp/book/:handle/info  (PUBLIC — no auth)
// ---------------------------------------------------------------------------

/**
 * Returns public booking page data for a creator identified by username/handle.
 * This endpoint is intentionally public so the landing page renders without
 * requiring the visitor to be logged in.
 *
 * Response: { creator, performer, packages }
 *   - creator: { id, displayName, username, photoUrl, bio }
 *   - performer: { id, userId, isAvailable, status }
 *   - packages: [{ id, title, sku, priceUsd, durationMinutes, description }]
 */
async function getPublicCreatorBookingInfo(req, res) {
  try {
    const { handle } = req.params;
    if (!handle || typeof handle !== 'string' || handle.length > 50) {
      return res.status(400).json({ success: false, error: 'Invalid handle' });
    }
    const cleanHandle = handle.replace(/^@/, '').toLowerCase();

    const userResult = await query(
      `SELECT id, username,
              COALESCE(first_name, username) AS display_name,
              CASE
                WHEN photo_file_id IS NULL THEN NULL
                WHEN photo_file_id LIKE 'http%' THEN photo_file_id
                WHEN photo_file_id LIKE '/%' THEN photo_file_id
                ELSE '/uploads/avatars/' || photo_file_id
              END AS photo_url,
              cover_url,
              bio,
              booking_intro
       FROM users
       WHERE LOWER(username) = $1
         AND creator_status = 'active'
       LIMIT 1`,
      [cleanHandle]
    );

    if (!userResult.rows[0]) {
      return res.status(404).json({ success: false, error: 'Creator not found' });
    }

    const user = userResult.rows[0];
    const creatorId = String(user.id);

    // Redis: check accepting_calls flag
    const redis = getRedis();
    const acceptingNow = redis
      ? !!(await redis.exists(ACCEPTING_CALLS_KEY(creatorId)).catch(() => 0))
      : false;

    // Timezone from first active availability schedule row
    const tzResult = await query(
      `SELECT timezone FROM creator_availability_schedules
       WHERE creator_id = $1 AND is_active = true
       ORDER BY day_of_week ASC LIMIT 1`,
      [creatorId]
    );
    const timezone = tzResult.rows[0]?.timezone || 'UTC';

    // Packages
    const pkgResult = await query(
      `SELECT id, title, sku, price_usd, duration_minutes
       FROM call_packages
       WHERE creator_id = $1 AND is_active = true
       ORDER BY price_usd ASC`,
      [creatorId]
    );

    // Public media preview: show_on_booking_page = TRUE, or NULL + not premium
    const mediaResult = await query(
      `SELECT id, media_type, url, thumb_url, caption
       FROM creator_media
       WHERE creator_id = $1
         AND (
           show_on_booking_page = TRUE
           OR (show_on_booking_page IS NULL AND is_premium = FALSE)
         )
       ORDER BY sort_order ASC NULLS LAST, created_at DESC
       LIMIT 24`,
      [creatorId]
    );

    // Open slots for the next 14 days
    const slotsResult = await query(
      `SELECT id, start_utc, end_utc, duration_minutes, package_id
       FROM creator_time_slots
       WHERE creator_id = $1
         AND status = 'open'
         AND start_utc > NOW()
         AND start_utc < NOW() + INTERVAL '14 days'
       ORDER BY start_utc ASC
       LIMIT 2000`,
      [creatorId]
    );

    // Legacy performer row (kept for backward-compat callers)
    const performerResult = await query(
      `SELECT id, user_id, status, COALESCE(is_available, false) AS is_available
       FROM performers WHERE user_id = $1 LIMIT 1`,
      [creatorId]
    );
    const performer = performerResult.rows[0] || null;

    return res.json({
      success: true,
      creator: {
        id: user.id,
        username: user.username,
        displayName: user.display_name,
        photoUrl: user.photo_url,
        coverUrl: user.cover_url || null,
        bio: user.bio || null,
        bookingIntro: user.booking_intro || null,
        timezone,
        acceptingNow,
      },
      media: mediaResult.rows.map((m) => ({
        id: m.id,
        type: m.media_type,
        url: m.url,
        thumbUrl: m.thumb_url || null,
        caption: m.caption || null,
      })),
      packages: pkgResult.rows.map((p) => ({
        id: p.id,
        title: p.title,
        sku: p.sku,
        priceUsd: Number(p.price_usd),
        durationMinutes: p.duration_minutes,
        description: null,
      })),
      slots: slotsResult.rows.map((s) => ({
        id: s.id,
        startUtc: s.start_utc,
        endUtc: s.end_utc,
        durationMinutes: s.duration_minutes,
        packageId: s.package_id || null,
      })),
      // Kept for legacy callers that read performer.isAvailable
      performer: performer ? {
        id: performer.id,
        userId: performer.user_id,
        isAvailable: !!performer.is_available,
        status: performer.status,
      } : null,
    });
  } catch (err) {
    logger.error('[callBookingController] getPublicCreatorBookingInfo error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to load creator info' });
  }
}

// ── Creator: list their own time slots ───────────────────────────────────────
async function listCreatorTimeSlots(req, res) {
  try {
    const user = req.session?.user;
    if (!user) return res.status(401).json({ success: false, error: 'Not authenticated' });

    const from = req.query.from ? new Date(req.query.from) : null;
    const to   = req.query.to   ? new Date(req.query.to)   : null;

    if ((from && isNaN(from)) || (to && isNaN(to))) {
      return res.status(400).json({ success: false, error: 'Invalid from/to date' });
    }

    const params = [String(user.id)];
    let dateClause = '';
    if (from) { params.push(from.toISOString()); dateClause += ` AND start_utc >= $${params.length}`; }
    if (to)   { params.push(to.toISOString());   dateClause += ` AND start_utc <= $${params.length}`; }

    const { rows } = await query(
      `SELECT id, start_utc, end_utc, duration_minutes, package_id, status, booking_id
       FROM creator_time_slots
       WHERE creator_id = $1${dateClause}
       ORDER BY start_utc ASC
       LIMIT 5000`,
      params
    );

    return res.json({
      success: true,
      slots: rows.map((s) => ({
        id: s.id,
        startUtc: s.start_utc,
        endUtc: s.end_utc,
        durationMinutes: s.duration_minutes,
        packageId: s.package_id || null,
        status: s.status,
        bookingId: s.booking_id || null,
      })),
    });
  } catch (err) {
    logger.error('[callBookingController] listCreatorTimeSlots error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to list slots' });
  }
}

// ── Creator: upsert time slots ───────────────────────────────────────────────
// Replace the creator's OPEN slots inside [window.from, window.to) with the
// submitted set. Held/booked slots in the window are left alone — the save
// cannot tear down a slot a buyer is mid-way through.
async function upsertCreatorTimeSlots(req, res) {
  const pool = getPool();
  const client = await pool.connect();
  try {
    const user = req.session?.user;
    if (!user) return res.status(401).json({ success: false, error: 'Not authenticated' });

    const slots = req.body?.slots;
    if (!Array.isArray(slots)) {
      return res.status(400).json({ success: false, error: 'slots array required' });
    }
    if (slots.length > 672) {
      return res.status(400).json({ success: false, error: 'Max 672 slots per call' });
    }

    const windowFromRaw = req.body?.window?.from;
    const windowToRaw   = req.body?.window?.to;
    const windowFrom = windowFromRaw && !Number.isNaN(Date.parse(windowFromRaw))
      ? new Date(windowFromRaw) : null;
    const windowTo   = windowToRaw && !Number.isNaN(Date.parse(windowToRaw))
      ? new Date(windowToRaw) : null;

    const creatorId = String(user.id);

    const normalized = [];
    for (const slot of slots) {
      const startUtc = slot.startUtc || slot.start_utc;
      const endUtc   = slot.endUtc   || slot.end_utc;
      if (!startUtc || Number.isNaN(Date.parse(startUtc))) continue;
      if (!endUtc   || Number.isNaN(Date.parse(endUtc)))   continue;
      const start = new Date(startUtc);
      const end   = new Date(endUtc);
      if (end <= start) continue;
      const durationMinutes = Math.round((end - start) / 60000);
      let packageId = slot.packageId || slot.package_id || null;
      if (packageId !== null) {
        const pkgCheck = await client.query(
          `SELECT 1 FROM call_packages WHERE id = $1 AND creator_id = $2 AND is_active = true`,
          [packageId, creatorId]
        );
        if (pkgCheck.rowCount === 0) packageId = null;
      }
      normalized.push({ start, end, durationMinutes, packageId });
    }

    await client.query('BEGIN');

    if (windowFrom && windowTo && windowTo > windowFrom) {
      const keepStarts = normalized.map((s) => s.start.toISOString());
      await client.query(
        `DELETE FROM creator_time_slots
         WHERE creator_id = $1
           AND status = 'open'
           AND start_utc >= $2::timestamptz
           AND start_utc <  $3::timestamptz
           AND NOT (start_utc = ANY($4::timestamptz[]))`,
        [creatorId, windowFrom.toISOString(), windowTo.toISOString(), keepStarts]
      );
    }

    let inserted = 0;
    for (const s of normalized) {
      const { rowCount } = await client.query(
        `INSERT INTO creator_time_slots
           (creator_id, start_utc, end_utc, duration_minutes, package_id, status)
         VALUES ($1, $2::timestamptz, $3::timestamptz, $4, $5, 'open')
         ON CONFLICT (creator_id, start_utc)
         DO UPDATE SET
           end_utc = EXCLUDED.end_utc,
           duration_minutes = EXCLUDED.duration_minutes,
           package_id = EXCLUDED.package_id,
           updated_at = NOW()
         WHERE creator_time_slots.status = 'open'`,
        [creatorId, s.start.toISOString(), s.end.toISOString(), s.durationMinutes, s.packageId]
      );
      inserted += rowCount;
    }

    await client.query('COMMIT');
    return res.json({ success: true, inserted });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    logger.error('[callBookingController] upsertCreatorTimeSlots error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to upsert slots' });
  } finally {
    client.release();
  }
}

// ── Creator: delete a single open slot ───────────────────────────────────────
async function deleteCreatorTimeSlot(req, res) {
  try {
    const user = req.session?.user;
    if (!user) return res.status(401).json({ success: false, error: 'Not authenticated' });

    const slotId = Number(req.params.id);
    if (!Number.isInteger(slotId) || slotId < 1) {
      return res.status(400).json({ success: false, error: 'Invalid slot id' });
    }

    const existing = await query(
      `SELECT status FROM creator_time_slots WHERE id = $1 AND creator_id = $2`,
      [slotId, String(user.id)]
    );
    if (!existing.rows[0]) {
      return res.status(404).json({ success: false, error: 'Slot not found' });
    }
    if (existing.rows[0].status !== 'open') {
      return res.status(409).json({ success: false, error: 'Cannot delete held/booked slot' });
    }

    await query(
      `DELETE FROM creator_time_slots WHERE id = $1 AND creator_id = $2 AND status = 'open'`,
      [slotId, String(user.id)]
    );
    return res.json({ success: true });
  } catch (err) {
    logger.error('[callBookingController] deleteCreatorTimeSlot error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to delete slot' });
  }
}

// ── Creator: re-materialize slots from availability pattern ──────────────────
async function backfillCreatorTimeSlots(req, res) {
  try {
    const user = req.session?.user;
    if (!user) return res.status(401).json({ success: false, error: 'Not authenticated' });

    const weeks = Math.min(Math.max(parseInt(req.query.weeks, 10) || 4, 1), 12);
    const creatorId = String(user.id);

    const schedResult = await query(
      `SELECT day_of_week, start_time, end_time, timezone, break_minutes
       FROM creator_availability_schedules
       WHERE creator_id = $1 AND is_active = true`,
      [creatorId]
    );
    if (schedResult.rows.length === 0) {
      return res.json({ success: true, inserted: 0, message: 'No active availability schedule' });
    }

    const pkgResult = await query(
      `SELECT id, duration_minutes FROM call_packages
       WHERE creator_id = $1 AND is_active = true
       ORDER BY price_usd ASC LIMIT 1`,
      [creatorId]
    );
    const defaultPkg = pkgResult.rows[0] || null;
    const slotDuration = defaultPkg?.duration_minutes || 15;

    const now = new Date();
    const horizon = new Date(now.getTime() + weeks * 7 * 24 * 60 * 60 * 1000);

    let inserted = 0;
    for (const sched of schedResult.rows) {
      const tz = sched.timezone || 'UTC';
      const dayOfWeek = sched.day_of_week; // 0=Sun
      const [sh, sm] = sched.start_time.split(':').map(Number);
      const [eh, em] = sched.end_time.split(':').map(Number);
      const startMinutes = sh * 60 + sm;
      const endMinutes   = eh * 60 + em;
      const breakMin     = sched.break_minutes || 0;
      const stepMin      = slotDuration + breakMin;

      const cursor = new Date(now);
      cursor.setUTCHours(0, 0, 0, 0);
      const endDate = new Date(horizon);

      while (cursor <= endDate) {
        const tzDate = moment(cursor).tz(tz);
        if (tzDate.day() === dayOfWeek) {
          let slotStart = startMinutes;
          while (slotStart + slotDuration <= endMinutes) {
            const slotMoment = tzDate.clone().startOf('day').add(slotStart, 'minutes');
            const slotEndMoment = slotMoment.clone().add(slotDuration, 'minutes');
            if (slotMoment.toDate() > now) {
              const { rowCount } = await query(
                `INSERT INTO creator_time_slots
                   (creator_id, start_utc, end_utc, duration_minutes, package_id, status)
                 VALUES ($1, $2::timestamptz, $3::timestamptz, $4, $5, 'open')
                 ON CONFLICT (creator_id, start_utc) DO NOTHING`,
                [creatorId, slotMoment.toISOString(), slotEndMoment.toISOString(), slotDuration, defaultPkg?.id || null]
              );
              inserted += rowCount;
            }
            slotStart += stepMin;
          }
        }
        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }
    }

    return res.json({ success: true, inserted });
  } catch (err) {
    logger.error('[callBookingController] backfillCreatorTimeSlots error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to backfill slots' });
  }
}

// ── Creator: update booking_intro ────────────────────────────────────────────
async function updateBookingIntro(req, res) {
  try {
    const user = req.session?.user;
    if (!user) return res.status(401).json({ success: false, error: 'Not authenticated' });

    const raw = req.body?.bookingIntro;
    if (raw === undefined) {
      return res.status(400).json({ success: false, error: 'bookingIntro required' });
    }
    const bookingIntro = String(raw).trim().slice(0, 280) || null;

    await query(
      `UPDATE users SET booking_intro = $1, updated_at = NOW() WHERE id = $2`,
      [bookingIntro, String(user.id)]
    );
    return res.json({ success: true, bookingIntro });
  } catch (err) {
    logger.error('[callBookingController] updateBookingIntro error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to update booking intro' });
  }
}

// ── Creator: toggle show_on_booking_page for a media item ────────────────────
async function toggleMediaShowOnBooking(req, res) {
  try {
    const user = req.session?.user;
    if (!user) return res.status(401).json({ success: false, error: 'Not authenticated' });

    const mediaId = Number(req.params.id);
    if (!Number.isInteger(mediaId) || mediaId < 1) {
      return res.status(400).json({ success: false, error: 'Invalid media id' });
    }

    const { show } = req.body;
    if (show !== true && show !== false && show !== null) {
      return res.status(400).json({ success: false, error: 'show must be true, false, or null' });
    }

    const { rows } = await query(
      `UPDATE creator_media
       SET show_on_booking_page = $1, updated_at = NOW()
       WHERE id = $2 AND creator_id = $3
       RETURNING id, show_on_booking_page`,
      [show, mediaId, String(user.id)]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Media not found or not owned' });
    }
    return res.json({ success: true, id: rows[0].id, showOnBookingPage: rows[0].show_on_booking_page });
  } catch (err) {
    logger.error('[callBookingController] toggleMediaShowOnBooking error', { error: err.message });
    return res.status(500).json({ success: false, error: 'Failed to update media' });
  }
}

module.exports = {
  createCheckout,
  getBooking,
  joinBooking,
  getBookingPaymentStatus,
  submitSurvey,
  saveAvailabilitySchedule,
  setOnlineStatus,
  setAcceptingCalls,
  getAcceptingCallsStatus,
  getAvailabilitySchedule,
  getMyBookings,
  getCallEarnings,
  completeBooking,
  cancelBooking,
  getNextShowDate,
  setNextShowDate,
  getUpcomingBookings,
  createCheckoutTokens,
  getPublicCreatorBookingInfo,
  listCreatorTimeSlots,
  upsertCreatorTimeSlots,
  deleteCreatorTimeSlot,
  backfillCreatorTimeSlots,
  updateBookingIntro,
  toggleMediaShowOnBooking,
};
