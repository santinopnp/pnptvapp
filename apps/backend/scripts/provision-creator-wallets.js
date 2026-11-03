'use strict';

/**
 * provision-creator-wallets.js
 *
 * Back-fills Privy embedded wallets for creators who were approved/active
 * before the dedicated creator Privy app was introduced, or who authenticated
 * without completing the Privy wallet setup step.
 *
 * Usage:
 *   node apps/backend/scripts/provision-creator-wallets.js
 *   node apps/backend/scripts/provision-creator-wallets.js --dry-run
 *
 * Flags:
 *   --dry-run   Log which creators would be provisioned without calling Privy.
 *
 * The script respects PRIVY_CREATOR_APP_ID / PRIVY_CREATOR_APP_SECRET so
 * wallets are provisioned under the dedicated creator Privy app when those
 * vars are set.  Requires the bot .env / .env.production to be loaded.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });
require('dotenv').config({ path: path.join(__dirname, '../../.env.production'), override: true });

const { query } = require('../config/postgres');
const { provisionCreatorWallet } = require('../services/payoutSplitService');
const logger = require('../utils/logger');

const DRY_RUN = process.argv.includes('--dry-run');

async function main() {
  console.log(`[provision-creator-wallets] Starting — dry-run=${DRY_RUN}`);

  const { rows } = await query(
    `SELECT id, username, creator_status
       FROM users
      WHERE creator_status IN ('active', 'approved_hold')
        AND (wallet_address IS NULL OR wallet_address = '')
      ORDER BY created_at ASC`
  );

  console.log(`[provision-creator-wallets] Found ${rows.length} creators without a wallet`);

  let provisioned = 0;
  let skipped     = 0;
  let failed      = 0;

  for (const user of rows) {
    if (DRY_RUN) {
      console.log(`  [DRY] Would provision: ${user.username} (${user.id}) [${user.creator_status}]`);
      continue;
    }

    try {
      const result = await provisionCreatorWallet(user.id);
      if (result.provisioned) {
        console.log(`  + Provisioned ${user.username} -> ${result.address}`);
        provisioned++;
      } else {
        console.log(`  - Skipped ${user.username}: ${result.reason}`);
        skipped++;
      }
    } catch (err) {
      console.error(`  x Failed ${user.username}: ${err.message}`);
      logger.error('[provision-creator-wallets] provision error', { userId: user.id, error: err.message });
      failed++;
    }

    // Brief pause between Privy API calls to avoid hitting rate limits.
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  console.log(
    `\n[provision-creator-wallets] Done — provisioned=${provisioned} skipped=${skipped} failed=${failed}`
  );
  process.exit(0);
}

main().catch((err) => {
  console.error('[provision-creator-wallets] Fatal error:', err);
  process.exit(1);
});
