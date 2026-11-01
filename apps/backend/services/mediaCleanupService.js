const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger');

const UPLOADS_BASE = path.resolve(__dirname, '../../public/uploads');

async function cleanupOldAvatars() {
  // Not yet implemented
}

async function cleanupOldPostMedia(days) {
  // Not yet implemented
}

async function cleanupOldDmMedia(days = 7) {
  const chatDir = path.join(UPLOADS_BASE, 'chat');
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  let deleted = 0;
  let freed = 0;

  if (!fs.existsSync(chatDir)) return { deleted, freed };

  let files;
  try {
    files = fs.readdirSync(chatDir);
  } catch (err) {
    logger.warn('[MediaCleanup] Cannot read chat dir', { error: err.message });
    return { deleted, freed };
  }

  for (const file of files) {
    const filePath = path.join(chatDir, file);
    try {
      const s = fs.statSync(filePath);
      if (s.isFile() && s.mtimeMs < cutoff) {
        freed += s.size;
        fs.unlinkSync(filePath);
        deleted++;
      }
    } catch (err) {
      logger.warn('[MediaCleanup] Skipping file', { file, error: err.message });
    }
  }

  logger.info('[MediaCleanup] DM media cleanup done', {
    deleted,
    freedMB: (freed / 1024 / 1024).toFixed(1),
    days,
  });

  return { deleted, freed };
}

module.exports = { cleanupOldAvatars, cleanupOldPostMedia, cleanupOldDmMedia };
