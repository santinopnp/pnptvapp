'use strict';

const onboardingService = require('../../../services/onboardingService');
const welcomeGateService = require('../../../services/welcomeGateService');
const logger = require('../../../utils/logger');

function _clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || null;
}

function _fail(res, err, label) {
  if (err.status === 404) return res.status(404).json({ error: 'user_not_found' });
  logger.error(`[SafetyConsent] ${label} error:`, err);
  return res.status(500).json({ error: 'internal_error' });
}

/**
 * GET /api/webapp/me/policy-update
 */
const getPolicyUpdate = async (req, res) => {
  try {
    return res.json(await onboardingService.getPolicyUpdateStatus(req.session.user.id));
  } catch (err) {
    return _fail(res, err, 'getPolicyUpdate');
  }
};

/**
 * POST /api/webapp/me/policy-update/accept
 */
const acceptPolicyUpdate = async (req, res) => {
  try {
    return res.json(await onboardingService.acceptPolicyUpdate(req.session.user.id, _clientIp(req)));
  } catch (err) {
    return _fail(res, err, 'acceptPolicyUpdate');
  }
};

const getWelcomeGate = async (req, res) => {
  try {
    return res.json(await welcomeGateService.getStatus(req.session.user.id));
  } catch (err) {
    return _fail(res, err, 'getWelcomeGate');
  }
};

const acceptWelcomeGate = async (req, res) => {
  try {
    return res.json(await welcomeGateService.ack(req.session.user.id));
  } catch (err) {
    return _fail(res, err, 'acceptWelcomeGate');
  }
};

module.exports = {
  getPolicyUpdate,
  acceptPolicyUpdate,
  getWelcomeGate,
  acceptWelcomeGate,
};
