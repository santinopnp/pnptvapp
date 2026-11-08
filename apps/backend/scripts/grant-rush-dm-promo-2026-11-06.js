#!/usr/bin/env node
'use strict';

/**
 * grant-rush-dm-promo-2026-11-06.js
 *
 * One-shot promo: credit 100 Ru$h to ALL active users so they can send
 * at least one direct message to Santino (costs 60 Ru$h per DM).
 *
 * Safe to re-run — dedup via token_ledger source_id prevents double-grant.
 * Grant goes to balance_tokens (regular pool), NOT gifted_balance.
 * Gifted pool cannot be spent on DMs; only regular balance can.
 *
 * Run (isolated container — never docker exec pnptv-bot):
 *   docker run --rm --network pnptvapp_default \
 *     --env-file <(docker exec pnptv-bot printenv | grep -v '^PATH=') \
 *     -v /opt/pnptvapp/apps/backend/scripts:/scripts \
 *     pnptv-bot:latest node /scripts/grant-rush-dm-promo-2026-11-06.js
 *
 * Dry-run:
 *   node grant-rush-dm-promo-2026-11-06.js --dry-run
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');

try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query, getClient } = require(path.join(BACKEND, 'config/postgres'));
const tokenLedgerService    = require(path.join(BACKEND, 'services/tokenLedgerService'));

const DRY_RUN    = process.argv.includes('--dry-run');
const CAMPAIGN   = 'rush-dm-promo-2026-11-06';
const GRANT_AMT  = 100;
const BATCH_SIZE = 200;
const DELAY_MS   = 50;

const AUDIENCE_SQL = `
  SELECT u.id
    FROM users u
   WHERE COALESCE(u.is_active, true) = true
     AND u.role != 'banned'
     AND (u.username IS NULL OR u.username NOT LIKE 'deleted_%')
   ORDER BY u.id
`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log(`\n═ grant-rush-dm-promo — ${CAMPAIGN} ═`);
  console.log(` Grant amount : ${GRANT_AMT} Ru$h (balance_tokens)`);
  console.log(` DM cost      : 60 Ru$h → covers 1 DM to Santino + 40 leftover`);
  if (DRY_RUN) console.log(' MODE: DRY RUN — no writes\n');

  // Load full audience
  const { rows: allUsers } = await query(AUDIENCE_SQL);
  console.log(` Audience     : ${allUsers.length} users`);

  // Load already-granted set for dedup (token_ledger where source_id = CAMPAIGN)
  const { rows: alreadyRows } = await query(
    `SELECT user_id FROM token_ledger WHERE source_id = $1`,
    [CAMPAIGN]
  );
  const alreadyGranted = new Set(alreadyRows.map((r) => String(r.user_id)));
  console.log(` Already done : ${alreadyGranted.size} (will skip)`);

  const eligible = allUsers.filter((u) => !alreadyGranted.has(String(u.id)));
  console.log(` To grant     : ${eligible.length}\n`);

  if (eligible.length === 0) {
    console.log('Nothing to do — all users already received the promo.');
    return;
  }

  let granted = 0;
  let errors  = 0;

  for (let i = 0; i < eligible.length; i += BATCH_SIZE) {
    const batch = eligible.slice(i, i + BATCH_SIZE);

    for (const user of batch) {
      if (DRY_RUN) { granted++; continue; }
      try {
        await tokenLedgerService.credit({
          userId      : String(user.id),
          balanceDelta: GRANT_AMT,
          reason      : 'admin_grant',
          sourceType  : 'promo',
          sourceId    : CAMPAIGN,
          actorId     : 'admin',
          metadata    : { campaign: CAMPAIGN, grantAmt: GRANT_AMT, note: 'dm-santino-promo' },
        });
        granted++;
      } catch (err) {
        errors++;
        console.error(`  ERROR user=${user.id}: ${err.message}`);
      }
    }

    const done = Math.min(i + BATCH_SIZE, eligible.length);
    console.log(` ✓ ${done}/${eligible.length} granted | errors: ${errors}`);

    if (i + BATCH_SIZE < eligible.length) await sleep(DELAY_MS);
  }

  console.log('\n═ SUMMARY ═');
  console.log(` Granted  : ${granted}`);
  console.log(` Skipped  : ${alreadyGranted.size} (already had promo)`);
  console.log(` Errors   : ${errors}`);
  console.log(` Total Ru$h issued: ${granted * GRANT_AMT}`);
  if (DRY_RUN) console.log('\n DRY RUN — nothing was written.');
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Fatal:', err);
    process.exit(1);
  });
}
