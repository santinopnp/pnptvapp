'use strict';

/**
 * FX Rate Service
 * Fetches and caches USD→LATAM currency exchange rates.
 *
 * Redis key: `fxrates` (ioredis auto-prepends REDIS_KEY_PREFIX, e.g. pnpapp:fxrates)
 * TTL: 86400s (24h)
 * Source: https://open.er-api.com/v6/latest/USD (free, no auth)
 * Fallback: static rates when API or Redis is unreachable
 */

const axios = require('axios');
const { getRedis } = require('../config/redis');
const logger = require('../utils/logger');

const REDIS_KEY = 'fxrates';
const REDIS_TTL = 86400; // 24 hours

const STATIC_FALLBACK = Object.freeze({
  COP: 4200,
  MXN: 17.5,
  BRL: 5.2,
  ARS: 950,
  CLP: 940,
});

const SUPPORTED_CURRENCIES = Object.keys(STATIC_FALLBACK);

/**
 * Fetch fresh rates from open.er-api.com and persist to Redis.
 * Returns the rates object or null on failure.
 * @returns {Promise<Object|null>}
 */
async function _fetchAndCache() {
  try {
    const response = await axios.get('https://open.er-api.com/v6/latest/USD', {
      timeout: 8000,
    });
    const allRates = response.data && response.data.rates;
    if (!allRates || typeof allRates !== 'object') {
      logger.warn('[fxRateService] Unexpected API response shape', { data: response.data });
      return null;
    }
    const snapshot = {};
    for (const code of SUPPORTED_CURRENCIES) {
      if (typeof allRates[code] === 'number') {
        snapshot[code] = allRates[code];
      } else {
        snapshot[code] = STATIC_FALLBACK[code];
      }
    }
    try {
      const redis = getRedis();
      await redis.set(REDIS_KEY, JSON.stringify(snapshot), 'EX', REDIS_TTL);
    } catch (redisErr) {
      logger.warn('[fxRateService] Redis write failed, returning live data without caching', {
        error: redisErr.message,
      });
    }
    return snapshot;
  } catch (err) {
    logger.error('[fxRateService] Failed to fetch rates from open.er-api.com', {
      error: err.message,
    });
    return null;
  }
}

/**
 * Get the cached rate snapshot from Redis.
 * Returns null on miss or error.
 * @returns {Promise<Object|null>}
 */
async function _getCached() {
  try {
    const redis = getRedis();
    const raw = await redis.get(REDIS_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (err) {
    logger.warn('[fxRateService] Redis read failed', { error: err.message });
    return null;
  }
}

/**
 * Get the exchange rate for a specific currency code (vs USD).
 * Returns a number. Falls back to static rates if live data is unavailable.
 *
 * @param {string} currencyCode - ISO 4217 code, e.g. 'COP'
 * @returns {Promise<number>}
 */
async function getRateForCurrency(currencyCode) {
  const code = (currencyCode || '').toUpperCase();
  try {
    let rates = await _getCached();
    if (!rates) {
      rates = await _fetchAndCache();
    }
    if (rates && typeof rates[code] === 'number') {
      return rates[code];
    }
  } catch (err) {
    logger.error('[fxRateService] getRateForCurrency error', { code, error: err.message });
  }
  return STATIC_FALLBACK[code] !== undefined ? STATIC_FALLBACK[code] : 1;
}

/**
 * Get a snapshot of all supported LATAM rates vs USD.
 * Returns { COP, MXN, BRL, ARS, CLP }. Falls back to static rates on error.
 *
 * @returns {Promise<{COP: number, MXN: number, BRL: number, ARS: number, CLP: number}>}
 */
async function getSupportedRates() {
  try {
    let rates = await _getCached();
    if (!rates) {
      rates = await _fetchAndCache();
    }
    if (rates) {
      return { ...STATIC_FALLBACK, ...rates };
    }
  } catch (err) {
    logger.error('[fxRateService] getSupportedRates error', { error: err.message });
  }
  return { ...STATIC_FALLBACK };
}

module.exports = { getRateForCurrency, getSupportedRates };
