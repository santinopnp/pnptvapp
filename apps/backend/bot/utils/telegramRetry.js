'use strict';

/**
 * telegramRetry.js
 *
 * Wraps a single Telegram API call with exponential-backoff retry logic.
 *
 * Retry rules:
 *  - 429 Too Many Requests: honour Telegram's retry_after (+ 1s buffer), then retry
 *  - 5xx server errors: exponential backoff (2^attempt seconds), then retry
 *  - any other error (403 permission, 400 bad request, etc.): throw immediately — do NOT retry
 *
 * @param {() => Promise<any>} fn        Async thunk that makes one Telegram API call
 * @param {{ maxAttempts?: number, label?: string }} opts
 * @returns {Promise<any>}
 */
async function telegramRetry(fn, opts = {}) {
  const maxAttempts = opts.maxAttempts ?? 3;
  const label       = opts.label       ?? 'telegram call';

  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;

      const httpCode   = err.code || err.response?.error_code || null;
      const errMessage = err.message || '';

      // 429 — rate limited: respect Telegram's retry_after header
      if (httpCode === 429 || /too many requests/i.test(errMessage)) {
        const retryAfter =
          err.parameters?.retry_after          ||
          err.response?.parameters?.retry_after ||
          _parseRetryAfterFromMessage(errMessage) ||
          5; // safe default

        const waitMs = (retryAfter + 1) * 1000;
        if (process.env.NODE_ENV !== 'test') {
          const logger = _getLogger();
          logger.warn(`[telegramRetry] ${label} — 429 rate limited, retrying in ${retryAfter + 1}s (attempt ${attempt}/${maxAttempts})`);
        }
        await _sleep(waitMs);
        continue;
      }

      // 5xx — Telegram server error: exponential backoff
      if (httpCode >= 500 && httpCode <= 599) {
        const waitMs = Math.pow(2, attempt) * 1000;
        if (process.env.NODE_ENV !== 'test') {
          const logger = _getLogger();
          logger.warn(`[telegramRetry] ${label} — ${httpCode} server error, retrying in ${waitMs / 1000}s (attempt ${attempt}/${maxAttempts})`);
        }
        await _sleep(waitMs);
        continue;
      }

      // All other errors (403, 400, network errors with no code): do not retry
      throw err;
    }
  }

  // Exhausted all attempts
  throw lastErr;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function _sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Extract retry_after seconds from a Telegram error message such as:
 * "Too Many Requests: retry after 7"
 */
function _parseRetryAfterFromMessage(msg) {
  const match = /retry after (\d+)/i.exec(msg);
  return match ? parseInt(match[1], 10) : null;
}

let _cachedLogger = null;
function _getLogger() {
  if (!_cachedLogger) {
    try {
      _cachedLogger = require('./logger');
    } catch {
      // Fallback to console if logger is not found at this path
      _cachedLogger = { warn: console.warn.bind(console) };
    }
  }
  return _cachedLogger;
}

module.exports = { telegramRetry };
