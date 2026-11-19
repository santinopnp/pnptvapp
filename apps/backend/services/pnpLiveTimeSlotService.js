const moment = require('moment-timezone');
const logger = require('../utils/logger');

/**
 * PNP Television Live Time Slot Service
 * Generates time slots with PNP-specific constraints:
 * - Duration: 30, 60, or 90 minutes
 * - Days: Thursday to Monday only
 * - Buffer: 15 minutes between slots
 * - Operating hours: 10 AM to 10 PM
 */

class PNPLiveTimeSlotService {
  /**
   * Generate time slots for a model with PNP constraints
   * @param {number} modelId - Model ID
   * @param {Date} startDate - Start date for slot generation
   * @param {number} durationMinutes - Duration in minutes (30, 60, or 90)
   * @returns {Promise<Array>} Available time slots
   */
  static async generateTimeSlots(modelId, startDate, durationMinutes) {
    try {
      // Validate duration
      const validDurations = [30, 60, 90];
      if (!validDurations.includes(durationMinutes)) {
        throw new Error('Invalid duration. Must be 30, 60, or 90 minutes.');
      }

      // All slot times are constructed in UTC via moment-timezone to avoid
      // DST/local-offset drift from new Date().setHours() which uses local time.
      const nowUtc = moment.utc();

      // Calculate the start and end dates for the time window
      // We want slots from Thursday to Monday (5 days)
      const slots = [];
      const daysToGenerate = 5; // Thursday to Monday

      // Start from the given startDate or today (UTC) if not provided
      const generationStartMoment = startDate
        ? moment.utc(startDate).startOf('day')
        : moment.utc().startOf('day');

      // Generate slots for each day in the window
      for (let dayOffset = 0; dayOffset < daysToGenerate; dayOffset++) {
        const dayMoment = generationStartMoment.clone().add(dayOffset, 'days');
        const dayOfWeek = dayMoment.day(); // 0=Sunday ... 6=Saturday

        // Only generate slots for Thursday (4) to Monday (1)
        const isValidDay = (dayOfWeek === 4) || // Thursday
                          (dayOfWeek === 5) || // Friday
                          (dayOfWeek === 6) || // Saturday
                          (dayOfWeek === 0) || // Sunday
                          (dayOfWeek === 1);   // Monday

        if (!isValidDay) {
          continue; // Skip days outside Thursday-Monday window
        }

        // PNP Live operates from 10 AM to 10 PM UTC (12 hours)
        const startHour = 10;
        const endHour = 22;

        // Generate slots every duration + 15 minute buffer
        const slotDurationWithBuffer = durationMinutes + 15;

        for (let hour = startHour; hour < endHour; hour++) {
          for (let minute = 0; minute < 60; minute += slotDurationWithBuffer) {
            // Construct slot start in UTC explicitly — avoids local-time drift
            const slotStart = dayMoment.clone().hour(hour).minute(minute).second(0).millisecond(0);
            const slotEnd = slotStart.clone().add(durationMinutes, 'minutes');

            // Hard boundary: slot must end by 22:00 UTC
            const endBoundary = dayMoment.clone().hour(endHour).minute(0).second(0).millisecond(0);
            if (slotEnd.isAfter(endBoundary)) {
              continue; // Skip slots that would end after 22:00 UTC
            }

            // Only include slots that are in the future
            if (slotStart.isSameOrBefore(nowUtc)) {
              continue;
            }

            // Add this slot
            slots.push({
              model_id: modelId,
              available_from: slotStart.toDate(),
              available_to: slotEnd.toDate(),
              duration_minutes: durationMinutes,
              is_booked: false,
              booking_id: null,
            });
          }
        }
      }

      // Sort slots by start time
      slots.sort((a, b) => a.available_from - b.available_from);

      logger.info('Generated PNP Live time slots', {
        modelId,
        count: slots.length,
        durationMinutes,
        startDate: generationStartMoment.toDate(),
      });

      return slots;

    } catch (error) {
      logger.error('Error generating PNP Live time slots:', error);
      throw new Error('Failed to generate time slots: ' + error.message);
    }
  }

  /**
   * Generate extended time slots for all durations
   * @param {number} modelId - Model ID
   * @param {Date} startDate - Start date for slot generation
   * @returns {Promise<Array>} Available time slots for extended durations
   */
  static async generateExtendedTimeSlots(modelId, startDate) {
    try {
      // Generate slots for all valid durations
      const durations = [30, 60, 90];
      let allSlots = [];

      for (const duration of durations) {
        const slots = await this.generateTimeSlots(modelId, startDate, duration);
        allSlots = allSlots.concat(slots);
      }

      // LOW-01: deduplicate by (start + duration) so a 60-min and 90-min slot that
      // share a start time are both preserved — the old start-only key silently
      // dropped the longer-duration variant.
      const uniqueSlots = [];
      const seenSlotKeys = new Set();

      for (const slot of allSlots) {
        const slotKey = `${slot.available_from.getTime()}|${slot.duration_minutes}`;
        if (!seenSlotKeys.has(slotKey)) {
          seenSlotKeys.add(slotKey);
          uniqueSlots.push(slot);
        }
      }

      return uniqueSlots;

    } catch (error) {
      logger.error('Error generating extended PNP Live time slots:', error);
      throw new Error('Failed to generate extended time slots: ' + error.message);
    }
  }

  /**
   * Get available slots for a specific date range
   * @param {number} modelId - Model ID
   * @param {Date} startDate - Start date
   * @param {Date} endDate - End date
   * @param {number} durationMinutes - Duration in minutes
   * @returns {Promise<Array>} Available slots
   */
  static async getAvailableSlots(modelId, startDate, endDate, durationMinutes) {
    try {
      // Generate all possible slots
      const allSlots = await this.generateTimeSlots(modelId, startDate, durationMinutes);

      // Filter slots within the date range
      const filteredSlots = allSlots.filter(slot => {
        const slotStart = new Date(slot.available_from);
        const slotEnd = new Date(slot.available_to);
        
        return slotStart >= startDate && slotEnd <= endDate;
      });

      return filteredSlots;

    } catch (error) {
      logger.error('Error getting available slots:', error);
      throw new Error('Failed to get available slots: ' + error.message);
    }
  }

  /**
   * Check if a day is within the Thursday-Monday window.
   * HIGH-05: uses moment.utc so local-time .getDay() drift is eliminated.
   * @param {Date|string} date - Date to check
   * @returns {boolean} True if within window
   */
  static isDayInWindow(date) {
    const dow = moment.utc(date).day(); // 0 = Sunday … 6 = Saturday
    return dow === 4 || dow === 5 || dow === 6 || dow === 0 || dow === 1;
  }

  /**
   * Get the next available Thursday (UTC).
   * HIGH-05: replaced new Date().setHours() with moment.utc chain.
   * @returns {Date} Next Thursday at 10:00 UTC
   */
  static getNextThursday() {
    const now = moment.utc();
    const daysUntil = (4 - now.day() + 7) % 7;
    // If today is Thursday and it's already past 10:00 UTC, advance a full week
    return now.clone()
      .add(daysUntil || 7, 'days')
      .startOf('day')
      .hour(10)
      .toDate();
  }

  /**
   * Get the Monday after next Thursday (UTC, end-of-operating-day).
   * HIGH-05: replaced new Date().setDate/setHours with moment.utc chain.
   * @returns {Date} Monday after next Thursday at 22:00 UTC
   */
  static getNextMondayAfterThursday() {
    const nextThursday = moment.utc(this.getNextThursday());
    return nextThursday.clone()
      .add(4, 'days') // Thursday + 4 days = Monday
      .startOf('day')
      .hour(22)
      .toDate();
  }

  /**
   * Get available days for PNP Live (Thursday to Monday).
   * HIGH-05: replaced new Date()/setDate with moment.utc chain.
   * @param {number} count - Number of weeks to include
   * @returns {Array<Date>} Available days as UTC Date objects
   */
  static getAvailableDays(count = 2) {
    const days = [];
    const nowUtc = moment.utc().startOf('day');

    for (let week = 0; week < count; week++) {
      for (let dayOffset = 0; dayOffset < 7; dayOffset++) {
        const date = nowUtc.clone().add(week * 7 + dayOffset, 'days');
        if (this.isDayInWindow(date.toDate())) {
          days.push(date.toDate());
        }
      }
    }

    return days;
  }

  /**
   * Validate if a time slot is within PNP Live operating hours
   * @param {Date} dateTime - Date and time to validate
   * @returns {boolean} True if within operating hours
   */
  static isWithinOperatingHours(dateTime) {
    const d = new Date(dateTime);
    const totalMinutes = d.getUTCHours() * 60 + d.getUTCMinutes();
    // Operating hours: 10:00–21:59 UTC (slots ending at 22:00 are excluded via strict <)
    return totalMinutes >= 600 && totalMinutes < 1320;
  }

  /**
   * Calculate buffer time between slots
   * @param {Date} previousEnd - End time of previous slot
   * @param {Date} nextStart - Start time of next slot
   * @returns {number} Buffer time in minutes
   */
  static calculateBufferTime(previousEnd, nextStart) {
    return (nextStart.getTime() - previousEnd.getTime()) / (1000 * 60);
  }
}

module.exports = PNPLiveTimeSlotService;
