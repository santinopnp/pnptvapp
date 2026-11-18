const { getRedis } = require('../../../config/redis');
const logger = require('../../../utils/logger');

const REDIS_KEY = 'pnpapp:creator:program:paused';

async function isCreatorProgramPaused() {
  try {
    const value = await getRedis().get(REDIS_KEY);
    return value === '1' || value === 'true';
  } catch (err) {
    logger.warn('creatorProgramGate: redis read failed, fail-open', { err: err.message });
    return false;
  }
}

async function creatorProgramGate(req, res, next) {
  if (await isCreatorProgramPaused()) {
    return res.status(423).json({
      success: false,
      error: 'creator_program_paused',
      message: 'The creator program is temporarily closed. New applications are not being accepted at this time.',
    });
  }
  return next();
}

module.exports = {
  creatorProgramGate,
  isCreatorProgramPaused,
  REDIS_KEY,
};
