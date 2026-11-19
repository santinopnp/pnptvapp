const { v4: uuidv4 } = require('uuid');
const BookingModel = require('../models/bookingModel');
const CallSessionModel = require('../models/callSessionModel');
const BookingNotificationModel = require('../models/bookingNotificationModel');
const PerformerModel = require('../models/performerModel');
const UserService = require('./userService');
const { getJaasRoomUrl, JAAS_APP_ID } = require('./jaasService');
const { CREATOR_REVENUE_RATE, PLATFORM_COMMISSION_RATE, EARNINGS_HOLD_HOURS } = require('../config/monetizationConfig');
const { query } = require('../config/postgres');
const logger = require('../utils/logger');
const callNotificationService = require('./callNotificationService');

const APP_URL = process.env.APP_PUBLIC_URL || 'https://pnptv.app';

/**
 * Private Call Booking Service
 * Orchestrates the complete booking flow: eligibility -> slot selection -> hold -> payment -> confirm
 */
class PrivateCallBookingService {
  // =====================================================
  // USER ELIGIBILITY
  // =====================================================

  /**
   * Check if user is eligible for private calls
   */
  static async checkEligibility(userId) {
    try {
      const user = await UserService.getUser(userId);

      if (!user) {
        return {
          eligible: false,
          reasons: ['user_not_found'],
          membership: null,
          isRestricted: false,
        };
      }

      const reasons = [];

      // Check age verification
      if (!user.age_verified_at) {
        reasons.push('age_not_verified');
      }

      // Check terms acceptance
      if (!user.termsAccepted && !user.terms_accepted) {
        reasons.push('terms_not_accepted');
      }

      // Check if restricted
      if (user.is_restricted) {
        reasons.push('user_restricted');
      }

      // Check if private calls are enabled for user
      if (user.private_calls_enabled === false) {
        reasons.push('private_calls_disabled');
      }

      // Check membership (require prime for private calls).
      // Fail-closed: if the entitlement service errors, deny access rather than
      // falling back to the potentially stale users.tier column.
      let hasPrime = false;
      try {
        const EntitlementAccessService = require('./entitlementAccessService');
        hasPrime = await EntitlementAccessService.hasEntitlement(userId, 'prime')
          || (user.tier || '').toLowerCase() === 'admin';
      } catch (entErr) {
        logger.error('[privateCallBookingService] entitlement check failed — denying (fail-closed)', { userId, error: entErr.message });
        reasons.push('entitlement_check_failed');
      }

      if (!hasPrime) {
        reasons.push('membership_required');
      }

      return {
        eligible: reasons.length === 0,
        reasons,
        membership: {
          tier: user.tier,
          expiresAt: user.subscription_expires_at,
        },
        isRestricted: user.is_restricted || false,
      };
    } catch (error) {
      logger.error('Error checking eligibility:', error);
      return {
        eligible: false,
        reasons: ['error'],
        membership: null,
        isRestricted: false,
      };
    }
  }

  // =====================================================
  // PERFORMER & AVAILABILITY
  // =====================================================

  /**
   * Get available performers
   */
  static async getAvailablePerformers() {
    try {
      return await PerformerModel.getAvailable();
    } catch (error) {
      logger.error('Error getting available performers:', error);
      return [];
    }
  }

  /**
   * Get performer details
   */
  static async getPerformer(performerId) {
    try {
      return await PerformerModel.getById(performerId);
    } catch (error) {
      logger.error('Error getting performer:', error);
      return null;
    }
  }

  /**
   * Compute available slots for a performer within a date range
   */
  static async getAvailableSlots(performerId, fromDate, toDate, durationMinutes = 30) {
    try {
      const performer = await PerformerModel.getById(performerId);
      if (!performer || performer.status !== 'active') {
        return [];
      }

      // Get existing bookings for the performer in the date range
      const existingBookings = await BookingModel.getByPerformer(performerId, {
        fromDate: fromDate.toISOString(),
        toDate: toDate.toISOString(),
      });

      // Filter to only active bookings
      const activeBookings = existingBookings.filter(b =>
        ['held', 'awaiting_payment', 'confirmed'].includes(b.status)
      );

      // Get availability rules from performer
      const availabilitySlots = await PerformerModel.getAvailabilitySlots(performerId, {
        startDate: fromDate.toISOString().split('T')[0],
        endDate: toDate.toISOString().split('T')[0],
        isAvailable: true,
        isBooked: false,
      });

      // Compute available slots based on schedule and existing bookings
      const slots = [];
      const bufferBefore = performer.bufferTimeBefore || 5;
      const bufferAfter = performer.bufferTimeAfter || 10;

      // Generate slots for each day
      const currentDate = new Date(fromDate);
      while (currentDate <= toDate) {
        const dayOfWeek = currentDate.getDay();
        const dateStr = currentDate.toISOString().split('T')[0];

        // Get availability for this day of week (from schedule or slots)
        const daySlots = availabilitySlots.filter(s =>
          s.date && s.date.toISOString().split('T')[0] === dateStr
        );

        // Default working hours if no specific slots: 10am - 10pm
        const workingHours = daySlots.length > 0
          ? daySlots.map(s => ({ start: s.startTime, end: s.endTime }))
          : [{ start: '10:00:00', end: '22:00:00' }];

        for (const hours of workingHours) {
          // Generate time slots
          const startHour = parseInt(hours.start.split(':')[0]);
          const startMinute = parseInt(hours.start.split(':')[1] || '0');
          const endHour = parseInt(hours.end.split(':')[0]);
          const endMinute = parseInt(hours.end.split(':')[1] || '0');

          let slotStart = new Date(currentDate);
          slotStart.setHours(startHour, startMinute, 0, 0);

          const dayEnd = new Date(currentDate);
          dayEnd.setHours(endHour, endMinute, 0, 0);

          while (slotStart < dayEnd) {
            const slotEnd = new Date(slotStart.getTime() + durationMinutes * 60 * 1000);

            // Check if slot is in the future (with buffer)
            const now = new Date();
            const minStartTime = new Date(now.getTime() + bufferBefore * 60 * 1000);

            if (slotStart >= minStartTime && slotEnd <= dayEnd) {
              // Check for conflicts with existing bookings
              const hasConflict = activeBookings.some(booking => {
                const bookingStart = new Date(booking.startTimeUtc);
                const bookingEnd = new Date(booking.endTimeUtc);
                const bookingStartWithBuffer = new Date(bookingStart.getTime() - bufferBefore * 60 * 1000);
                const bookingEndWithBuffer = new Date(bookingEnd.getTime() + bufferAfter * 60 * 1000);

                return slotStart < bookingEndWithBuffer && slotEnd > bookingStartWithBuffer;
              });

              if (!hasConflict) {
                slots.push({
                  startUtc: slotStart.toISOString(),
                  endUtc: slotEnd.toISOString(),
                  durationMinutes,
                  available: true,
                });
              }
            }

            // Move to next slot (30-minute intervals)
            slotStart = new Date(slotStart.getTime() + 30 * 60 * 1000);
          }
        }

        // Move to next day
        currentDate.setDate(currentDate.getDate() + 1);
      }

      return slots;
    } catch (error) {
      logger.error('Error getting available slots:', error);
      return [];
    }
  }

  // =====================================================
  // BOOKING LIFECYCLE
  // =====================================================

  /**
   * Create a draft booking
   */
  static async createBooking(data) {
    try {
      // Calculate price
      const performer = await PerformerModel.getById(data.performerId);
      if (!performer) {
        return { success: false, error: 'performer_not_found' };
      }

      // Price calculation: base_price_cents * (duration / 30)
      const priceMultiplier = data.durationMinutes / 30;
      const priceCents = Math.round(performer.basePriceCents * priceMultiplier);

      // Check slot availability
      const endTime = new Date(new Date(data.startTimeUtc).getTime() + data.durationMinutes * 60 * 1000);
      const isAvailable = await BookingModel.isSlotAvailable(
        data.performerId,
        data.startTimeUtc,
        endTime.toISOString()
      );

      if (!isAvailable) {
        return { success: false, error: 'slot_not_available' };
      }

      const booking = await BookingModel.create({
        userId: data.userId,
        performerId: data.performerId,
        callType: data.callType,
        durationMinutes: data.durationMinutes,
        startTimeUtc: data.startTimeUtc,
        priceCents,
        currency: performer.currency || 'USD',
      });

      return { success: true, booking };
    } catch (error) {
      logger.error('Error creating booking:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Hold a booking slot
   */
  static async holdBooking(bookingId, holdMinutes = 10) {
    try {
      return await BookingModel.hold(bookingId, holdMinutes);
    } catch (error) {
      logger.error('Error holding booking:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Confirm rules acceptance
   */
  static async confirmRules(bookingId) {
    try {
      return await BookingModel.confirmRules(bookingId);
    } catch (error) {
      logger.error('Error confirming rules:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Cancel a booking
   */
  static async cancelBooking(bookingId, reason, cancelledBy = 'user', userId = null) {
    try {
      const result = await BookingModel.cancel(bookingId, reason, cancelledBy, userId);

      if (result.success) {
        // Cancel any scheduled notifications
        await BookingNotificationModel.cancelByBooking(bookingId);

        // Destroy any created session
        const session = await CallSessionModel.getByBookingId(bookingId);
        if (session) {
          await CallSessionModel.destroy(session.id);
        }

        // CALL-M-06: Post-cancel cleanup — mark associated payment refunded and
        // void creator earnings so a cancelled booking is never paid out.
        try {
          await query(
            `UPDATE booking_payments
                SET status = 'refunded', updated_at = NOW()
              WHERE booking_id = $1 AND status NOT IN ('refunded', 'cancelled')`,
            [bookingId]
          );

          await query(
            `UPDATE creator_earnings
                SET status = 'cancelled', updated_at = NOW()
              WHERE source_booking_id = $1 AND status NOT IN ('paid', 'cancelled')`,
            [bookingId]
          );
        } catch (cleanupErr) {
          logger.warn('[privateCallBookingService] cancelBooking cleanup failed', { bookingId, error: cleanupErr.message });
        }
      }

      return result;
    } catch (error) {
      logger.error('Error cancelling booking:', error);
      return { success: false, error: error.message };
    }
  }

  // =====================================================
  // PAYMENT FLOW
  // =====================================================

  /**
   * Create payment link for booking
   */
  static async createPaymentLink(bookingId, provider = 'wallet_usdc', expiresMinutes = 10) {
    // ePayco was removed as an active payment rail. Only wallet_usdc is supported.
    if (provider !== 'wallet_usdc') {
      throw Object.assign(
        new Error(`Payment provider '${provider}' is no longer supported. Use wallet_usdc.`),
        { code: 'UNSUPPORTED_PROVIDER', status: 400 }
      );
    }

    try {
      const booking = await BookingModel.getById(bookingId);
      if (!booking) {
        return { success: false, error: 'booking_not_found' };
      }

      if (booking.status !== 'awaiting_payment') {
        return { success: false, error: 'invalid_booking_status' };
      }

      const expiresAt = new Date(Date.now() + expiresMinutes * 60 * 1000);

      // Create payment record
      const payment = await BookingModel.createPayment({
        bookingId,
        provider,
        amountCents: booking.priceCents,
        currency: booking.currency,
        expiresAt: expiresAt.toISOString(),
        metadata: {
          performerName: booking.performerName,
          durationMinutes: booking.durationMinutes,
          callType: booking.callType,
        },
      });

      const paymentId = payment.id;
      const domain = process.env.BOT_WEBHOOK_DOMAIN || 'https://pnptv.app';
      const paymentLink = `${domain}/checkout/${paymentId}`;

      // Update payment with link
      await BookingModel.updatePaymentLink(paymentId, paymentLink);

      logger.info('Payment link created', { bookingId, paymentId, provider });

      return {
        success: true,
        paymentId,
        paymentLink,
        expiresAt,
        amountCents: booking.priceCents,
        currency: booking.currency,
      };
    } catch (error) {
      logger.error('Error creating payment link:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Handle payment completion (called from webhook)
   */
  static async handlePaymentComplete(paymentId, providerPaymentId = null) {
    try {
      // Get payment and booking
      const payment = await this.getPaymentById(paymentId);
      if (!payment) {
        // Try to find by provider payment ID
        if (providerPaymentId) {
          // Would need to implement search by provider ID
          logger.error('Payment not found', { paymentId, providerPaymentId });
        }
        return { success: false, error: 'payment_not_found' };
      }

      // Idempotency: if booking is already confirmed, return success without re-processing
      const existingBooking = await BookingModel.getById(payment.bookingId);
      if (existingBooking && existingBooking.status === 'confirmed') {
        logger.info('handlePaymentComplete: booking already confirmed, skipping (idempotent)', {
          paymentId, bookingId: payment.bookingId,
        });
        return { success: true, booking: existingBooking, session: null, alreadyProcessed: true };
      }

      // Update payment status
      await BookingModel.updatePaymentStatus(paymentId, 'paid', { providerPaymentId });

      // Confirm booking
      const confirmResult = await BookingModel.confirm(payment.bookingId);
      if (!confirmResult.success) {
        return { success: false, error: 'booking_confirmation_failed' };
      }

      const booking = confirmResult.booking;

      // call_sessions row is now exclusively created by callCheckoutService.onCallPaymentSuccess
      // (which runs in the payment webhook path and sets room_provider='livekit').
      // Creating a second row here caused an ON CONFLICT DO UPDATE race where whichever
      // service ran last would overwrite the other's provider/roomId, splitting participants
      // across rooms. The session field in the return value is kept for API compatibility.

      // Schedule reminders
      const performer = await PerformerModel.getById(booking.performerId);
      await BookingNotificationModel.scheduleBookingReminders(
        { ...booking, performerName: performer?.displayName },
        performer?.userId
      );

      // Fire-and-forget: send immediate confirmation emails + Telegram + system DMs
      const _bookingId = payment.bookingId;
      const _performer = performer;
      const _booking = booking;
      ;(async () => {
        try {
          // CALL-H-03: NX lock prevents duplicate notification dispatch when both
          // handlePaymentComplete (here) and onCallPaymentSuccess (callCheckoutService)
          // fire for the same booking on the wallet path. Whichever fires first wins.
          try {
            const { getRedis: _gr } = require('../config/redis');
            const _rr = _gr();
            const _nk = `booking:notif:sent:${_bookingId}`;
            const _la = await _rr.set(_nk, '1', 'EX', 300, 'NX');
            if (!_la) {
              logger.info('[privateCallBookingService] notification already dispatched for booking, skipping', { bookingId: _bookingId });
              return;
            }
          } catch (_le) {
            // Redis down — proceed rather than silently drop all notifications
            logger.warn('[privateCallBookingService] notification dedup lock failed, proceeding', { bookingId: _bookingId, error: _le.message });
          }

          const sendSystemDM = require('./sendSystemDM');
          const SYSTEM_ID = process.env.SYSTEM_DM_SENDER_ID || '8552451957'; // PNPTVADMIN

          // Fetch member info + both users' timezones in one query
          const { rows: userRows } = await query(
            `SELECT id, username,
                    COALESCE(NULLIF(TRIM(first_name || ' ' || COALESCE(last_name,'')), ''), username) AS display_name,
                    timezone
             FROM users WHERE id = ANY($1::text[])`,
            [[String(_booking.userId), String(_performer?.userId)]]
          );
          const byId = Object.fromEntries(userRows.map(r => [String(r.id), r]));
          const memberInfo  = byId[String(_booking.userId)]  || {};
          const creatorInfo = byId[String(_performer?.userId)] || {};

          const joinUrl = `${APP_URL}/call/${_bookingId}`;
          const callInfo = { meetingUrl: joinUrl };

          const creatorName = _performer?.displayName || 'the creator';
          const memberName  = memberInfo.display_name || memberInfo.username || 'your client';

          // Build a time label using the recipient's stored timezone,
          // falling back to relative time when timezone is unknown.
          function timeLabel(startUtc, tz) {
            if (!startUtc) return 'Scheduled';
            const start = new Date(startUtc);
            const diffMs  = start.getTime() - Date.now();
            const diffMin = Math.round(diffMs / 60000);
            const rel = diffMin <= 0 ? 'right now'
              : diffMin === 1 ? 'in 1 minute'
              : `in ${diffMin} minutes`;
            if (tz) {
              try {
                const localStr = start.toLocaleString('en-US', {
                  timeZone: tz, weekday: 'short', month: 'short', day: 'numeric',
                  hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short',
                });
                return `${localStr} (${rel})`;
              } catch { /* fall through */ }
            }
            return `starts ${rel}`;
          }

          const creatorTimeLabel = timeLabel(_booking.startTimeUtc, creatorInfo.timezone);
          const memberTimeLabel  = timeLabel(_booking.startTimeUtc, memberInfo.timezone);

          // Escape Markdown special characters in user-supplied content to prevent
          // injection into Telegram Markdown-formatted messages.
          const escapeMd = (s) => String(s ?? '').replace(/[_*`[\]()]/g, '\\$&');
          const clientNotesBlock = _booking.clientNotes
            ? `\n📝 Client notes:\n${escapeMd(_booking.clientNotes)}\n`
            : '';

          const dmForCreator =
`📞 New Private Call Booked!

A 1-on-1 call with ${memberName} has been confirmed.

⏰ ${creatorTimeLabel}
⏱ ${_booking.durationMinutes} minutes
${clientNotesBlock}
🔗 Your join link:
${joinUrl}

You can enter the room 15 minutes early to set up. Your client will be held in a waiting room and admitted automatically when the call begins.`;

          const dmForMember =
`📞 Your Private Call is Confirmed!

Your 1-on-1 call with ${creatorName} has been confirmed.

⏰ ${memberTimeLabel}
⏱ ${_booking.durationMinutes} minutes

👉 Join here:
${joinUrl}

You can visit the link 15 minutes before the call. You will see a waiting room and be admitted automatically when the call begins.`;

          await Promise.allSettled([
            // Email + Telegram confirmations
            callNotificationService.sendBookingConfirmationToMember(
              String(_booking.userId),
              { creator_name: creatorName, start_at: _booking.startTimeUtc, duration_minutes: _booking.durationMinutes },
              callInfo
            ),
            callNotificationService.sendBookingConfirmationToCreator(
              String(_performer?.userId),
              { start_at: _booking.startTimeUtc, duration_minutes: _booking.durationMinutes },
              { username: memberInfo.username, display_name: memberInfo.display_name },
              callInfo
            ),
            // System DMs
            sendSystemDM(SYSTEM_ID, String(_booking.userId),    dmForMember,  query),
            sendSystemDM(SYSTEM_ID, String(_performer?.userId), dmForCreator, query),
          ]);
        } catch (notifErr) {
          logger.warn('[privateCallBookingService] booking confirmation notification failed (non-fatal)', {
            bookingId: _bookingId, error: notifErr.message,
          });
        }
      })();

      logger.info('Payment completed, booking confirmed', { paymentId, bookingId: payment.bookingId });

      return {
        success: true,
        booking,
        session: null,
      };
    } catch (error) {
      logger.error('Error handling payment completion:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Get payment by ID
   */
  static async getPaymentById(paymentId) {
    try {
      const { query } = require('../config/postgres');
      const sql = `SELECT * FROM booking_payments WHERE id = $1`;
      const result = await query(sql, [paymentId]);
      return BookingModel.mapRowToPayment(result.rows[0]);
    } catch (error) {
      logger.error('Error getting payment:', error);
      return null;
    }
  }

  /**
   * Check payment status
   */
  static async checkPaymentStatus(bookingId) {
    try {
      const payment = await BookingModel.getPaymentByBooking(bookingId);
      if (!payment) {
        return { status: 'not_found' };
      }

      return {
        status: payment.status,
        paymentId: payment.id,
        paymentLink: payment.paymentLink,
        expiresAt: payment.expiresAt,
        paidAt: payment.paidAt,
      };
    } catch (error) {
      logger.error('Error checking payment status:', error);
      return { status: 'error' };
    }
  }

  // =====================================================
  // CALL SESSION MANAGEMENT
  // =====================================================

  /**
   * Create call session for confirmed booking
   */
  static async createCallSession(bookingId) {
    try {
      const booking = await BookingModel.getById(bookingId);
      if (!booking) {
        return { success: false, error: 'booking_not_found' };
      }

      // Generate a cryptographically unpredictable room ID using a full UUID suffix
      const roomId = `pnptv-priv-${uuidv4()}`;

      // Tokens are issued per-request at join time (see callBookingController joinBooking).
      // Store the base room URL (without token) for reference.
      const jaasRoomBase = `https://8x8.vc/${JAAS_APP_ID}/${encodeURIComponent(roomId)}`;
      const joinUrlUser = JSON.stringify({ provider: 'jitsi', roomId, roomUrl: jaasRoomBase });
      const joinUrlPerformer = JSON.stringify({ provider: 'jitsi', roomId, roomUrl: jaasRoomBase });

      // Create session
      const session = await CallSessionModel.create({
        bookingId,
        roomProvider: 'jitsi',
        roomId,
        roomName: `Private Call - ${booking.performerName}`,
        joinUrlUser,
        joinUrlPerformer,
        maxParticipants: 2,
        recordingDisabled: true,
      });

      logger.info('Call session created', { bookingId, sessionId: session.id, roomId });

      return { success: true, session };
    } catch (error) {
      logger.error('Error creating call session:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Get call session for booking
   */
  static async getCallSession(bookingId) {
    try {
      return await CallSessionModel.getByBookingId(bookingId);
    } catch (error) {
      logger.error('Error getting call session:', error);
      return null;
    }
  }

  /**
   * Start call session
   */
  static async startCallSession(bookingId) {
    try {
      const session = await CallSessionModel.getByBookingId(bookingId);
      if (!session) {
        return { success: false, error: 'session_not_found' };
      }

      return await CallSessionModel.start(session.id);
    } catch (error) {
      logger.error('Error starting call session:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * End call session
   */
  static async endCallSession(bookingId) {
    try {
      const session = await CallSessionModel.getByBookingId(bookingId);
      if (!session) {
        return { success: false, error: 'session_not_found' };
      }

      const endResult = await CallSessionModel.end(session.id);

      if (endResult.success) {
        await BookingModel.complete(bookingId);
        PrivateCallBookingService._onCallCompleted(bookingId).catch(() => {});
      }

      return endResult;
    } catch (error) {
      logger.error('Error ending call session:', error);
      return { success: false, error: error.message };
    }
  }

  // =====================================================
  // USER BOOKINGS
  // =====================================================

  /**
   * Get user's bookings
   */
  static async getUserBookings(userId, options = {}) {
    try {
      return await BookingModel.getByUser(userId, options);
    } catch (error) {
      logger.error('Error getting user bookings:', error);
      return [];
    }
  }

  /**
   * Get booking details
   */
  static async getBooking(bookingId) {
    try {
      return await BookingModel.getById(bookingId);
    } catch (error) {
      logger.error('Error getting booking:', error);
      return null;
    }
  }

  // =====================================================
  // CRON JOBS
  // =====================================================

  /**
   * Expire held bookings (run every minute)
   */
  static async expireHeldBookings() {
    try {
      return await BookingModel.expireHeldBookings();
    } catch (error) {
      logger.error('Error expiring held bookings:', error);
      return 0;
    }
  }

  /**
   * Send pending notifications (run every minute)
   */
  static async sendPendingNotifications(bot) {
    try {
      const notifications = await BookingNotificationModel.getDuePending();
      let sentCount = 0;

      for (const notification of notifications) {
        try {
          const message = this.formatNotificationMessage(notification);

          await bot.telegram.sendMessage(notification.userId, message, {
            parse_mode: 'Markdown',
          });

          await BookingNotificationModel.markSent(notification.id);
          sentCount++;
        } catch (sendError) {
          logger.error('Error sending notification:', { notificationId: notification.id, error: sendError.message });
          await BookingNotificationModel.markFailed(notification.id, sendError.message);
        }
      }

      if (sentCount > 0) {
        logger.info('Sent pending notifications', { count: sentCount });
      }

      return sentCount;
    } catch (error) {
      logger.error('Error sending pending notifications:', error);
      return 0;
    }
  }

  /**
   * Format notification message
   */
  static formatNotificationMessage(notification) {
    const { type, payload, startTimeUtc, performerName, durationMinutes } = notification;

    // CALL-L-01: Escape Markdown special characters in user-supplied performerName
    // to prevent injection into Telegram Markdown-formatted messages.
    const escapeMd = (s) => String(s ?? '').replace(/[_*`[\]()]/g, '\\$&');
    const safeName = escapeMd(performerName);
    const safePayloadName = escapeMd(payload?.performerName);

    switch (type) {
      case 'reminder_60':
        return `🔔 *Reminder: Private Call in 60 minutes*\n\n` +
          `🎭 With: ${safeName}\n` +
          `⏱ Duration: ${durationMinutes} minutes\n\n` +
          `Get ready for your call!`;

      case 'reminder_15':
        return `🔔 *Reminder: Private Call in 15 minutes*\n\n` +
          `🎭 With: ${safeName}\n` +
          `⏱ Duration: ${durationMinutes} minutes\n\n` +
          `Make sure you're in a quiet place with good internet.`;

      case 'reminder_5':
        return `⚡ *Your call starts in 5 minutes!*\n\n` +
          `🎭 With: ${safeName}\n\n` +
          `Tap the button below to join when ready.`;

      case 'followup':
        return `✅ *Hope you enjoyed your call with ${safePayloadName}!*\n\n` +
          `If you have any feedback, we'd love to hear it.`;

      case 'feedback_request':
        return `⭐ *How was your call with ${safePayloadName}?*\n\n` +
          `Your feedback helps us improve. Would you like to rate your experience?`;

      default:
        return `📢 You have a notification about your private call booking.`;
    }
  }

  /**
   * Auto-end overdue calls (run every minute)
   */
  static async autoEndOverdueCalls() {
    try {
      const overdueSessions = await CallSessionModel.getOverdueSessions();
      let endedCount = 0;

      for (const session of overdueSessions) {
        try {
          await CallSessionModel.end(session.id);
          await BookingModel.complete(session.bookingId);
          PrivateCallBookingService._onCallCompleted(session.bookingId).catch(() => {});
          endedCount++;
        } catch (endError) {
          logger.error('Error auto-ending session:', { sessionId: session.id, error: endError.message });
        }
      }

      if (endedCount > 0) {
        logger.info('Auto-ended overdue calls', { count: endedCount });
      }

      return endedCount;
    } catch (error) {
      logger.error('Error auto-ending overdue calls:', error);
      return 0;
    }
  }

  /**
   * Check for no-shows (run every 5 minutes)
   */
  /**
   * Post-completion hook: record creator earnings + send survey prompt to member.
   * Fire-and-forget — all errors are swallowed so they never block the caller.
   */
  static async _onCallCompleted(bookingId) {
    try {
      const booking = await BookingModel.getById(bookingId);
      if (!booking) return;

      const performer = await PerformerModel.getById(booking.performerId);
      if (!performer) return;

      // 1. Record 70/30 earnings split in creator_earnings (holding, 72h hold)
      const grossAmount = (booking.priceCents || 0) / 100;
      if (grossAmount > 0) {
        try {
          const amountCreator = Math.round(grossAmount * CREATOR_REVENUE_RATE * 100) / 100;
          const amountPlatform = Math.round(grossAmount * PLATFORM_COMMISSION_RATE * 100) / 100;
          const pmtRow = await query(
            `SELECT payment_id FROM bookings WHERE id = $1 LIMIT 1`,
            [bookingId]
          );
          const sourcePaymentId = pmtRow.rows[0]?.payment_id || null;
          await query(
            `INSERT INTO creator_earnings
               (creator_id, amount_gross, amount_creator, amount_platform, status, available_at, source_payment_id, period_month)
             VALUES ($1, $2, $3, $4, 'holding', NOW() + ($5 || ' hours')::interval, $6, date_trunc('month', CURRENT_DATE))
             ON CONFLICT (source_payment_id, creator_id) WHERE source_payment_id IS NOT NULL DO NOTHING`,
            [performer.userId, grossAmount, amountCreator, amountPlatform, String(EARNINGS_HOLD_HOURS), sourcePaymentId]
          );
          logger.info('[privateCallBookingService] creator earnings recorded on completion', {
            bookingId, creatorId: performer.userId, grossAmount, amountCreator,
          });
        } catch (earningsErr) {
          logger.warn('[privateCallBookingService] creator_earnings insert failed (non-fatal)', {
            bookingId, error: earningsErr.message,
          });
        }
      }

      // 2. Send post-call survey prompt to member
      const creatorUserRow = await query(
        `SELECT username FROM users WHERE id = $1 LIMIT 1`,
        [performer.userId]
      );
      const callNotificationService = require('./callNotificationService');
      await callNotificationService.sendPostCallSurveyPrompt(
        booking.userId,
        bookingId,
        performer.displayName || 'the creator',
        creatorUserRow.rows[0]?.username || null
      );
    } catch (err) {
      logger.warn('[privateCallBookingService] _onCallCompleted hook failed', { bookingId, error: err.message });
    }
  }

  static async checkNoShows(gracePeriodMinutes = 10) {
    try {
      const { query } = require('../config/postgres');

      // Find confirmed bookings where the SCHEDULED CALL WINDOW has fully
      // elapsed (end_time_utc + grace) with no session ever going live.
      // Anchoring to end_time_utc (not start_time_utc) prevents flagging
      // calls that are still in progress within their booked window.
      const sql = `
        SELECT b.id as booking_id, s.id as session_id
        FROM bookings b
        LEFT JOIN call_sessions s ON b.id = s.booking_id
        WHERE b.status = 'confirmed'
          AND b.end_time_utc + ($1 || ' minutes')::INTERVAL < NOW()
          AND (s.id IS NULL OR s.status = 'scheduled')
      `;

      const result = await query(sql, [gracePeriodMinutes]);
      let noShowCount = 0;

      for (const row of result.rows) {
        await BookingModel.markNoShow(row.booking_id);
        if (row.session_id) {
          await CallSessionModel.destroy(row.session_id);
        }
        noShowCount++;
      }

      if (noShowCount > 0) {
        logger.info('Marked no-shows', { count: noShowCount });
      }

      return noShowCount;
    } catch (error) {
      logger.error('Error checking no-shows:', error);
      return 0;
    }
  }
}

module.exports = PrivateCallBookingService;
