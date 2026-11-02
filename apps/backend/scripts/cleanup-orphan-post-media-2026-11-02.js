#!/usr/bin/env node
/**
 * One-off: unlink on-disk media for already-soft-deleted social posts.
 *
 * Context: SocialPostService.deletePost called MediaCleanupService.deletePostMedia
 * for months, but the function didn't exist (fixed in PR #12 on 2026-11-02).
 * Every delete left the row soft-deleted but the files on disk. Backlog on
 * prod: ~1759 soft-deleted posts, ~39 GB total posts/ dir.
 *
 * Dry-run by default. Pass --execute to actually unlink.
 */
'use strict';
const fs = require('fs');
const fsp = require('fs').promises;
const path = require('path');
const { query } = require('../config/postgres');
const logger = require('../utils/logger');

const EXECUTE = process.argv.includes('--execute');
const PUBLIC_BASE = path.resolve(__dirname, '../../../public');
const UPLOADS_BASE = path.resolve(PUBLIC_BASE, 'uploads');

function resolveUploadPath(urlPath) {
  if (!urlPath || typeof urlPath !== 'string') return null;
  if (!urlPath.startsWith('/uploads/')) return null;
  const abs = path.resolve(PUBLIC_BASE, urlPath.replace(/^\//, ''));
  if (!abs.startsWith(UPLOADS_BASE + path.sep)) return null;
  return abs;
}

async function statOrNull(abs) {
  try {
    const s = await fsp.stat(abs);
    return s.isFile() ? s : null;
  } catch { return null; }
}

async function main() {
  console.log(`Mode: ${EXECUTE ? 'EXECUTE' : 'DRY-RUN'}`);
  const { rows } = await query(
    `SELECT id, media_url, video_thumbnail_url
       FROM social_posts
      WHERE is_deleted = true
        AND (
          media_url LIKE '/uploads/%' OR
          video_thumbnail_url LIKE '/uploads/%'
        )
      ORDER BY id`
  );
  console.log(`candidates: ${rows.length} soft-deleted posts with /uploads/ media`);

  const summary = { postsExamined: 0, filesFound: 0, filesMissing: 0, filesDeleted: 0, bytesFreed: 0, errors: 0 };

  for (const row of rows) {
    summary.postsExamined++;
    const candidates = [row.media_url, row.video_thumbnail_url].map(resolveUploadPath).filter(Boolean);
    for (const abs of candidates) {
      const stat = await statOrNull(abs);
      if (!stat) { summary.filesMissing++; continue; }
      summary.filesFound++;
      if (EXECUTE) {
        try {
          await fsp.unlink(abs);
          summary.filesDeleted++;
          summary.bytesFreed += stat.size;
        } catch (err) {
          summary.errors++;
          console.error(`  [ERR] unlink ${abs}: ${err.message}`);
        }
      } else {
        summary.bytesFreed += stat.size;
      }
    }
  }

  const mb = (summary.bytesFreed / 1024 / 1024).toFixed(1);
  const gb = (summary.bytesFreed / 1024 / 1024 / 1024).toFixed(2);
  console.log(`\n=== SUMMARY ===`);
  console.log(JSON.stringify(summary, null, 2));
  console.log(`\nTotal size: ${mb} MB (${gb} GB)`);
  if (!EXECUTE) {
    console.log(`\nDRY-RUN complete. Re-run with --execute to unlink.`);
  }
  process.exit(summary.errors ? 1 : 0);
}

main().catch(err => { console.error('FATAL', err); process.exit(1); });
