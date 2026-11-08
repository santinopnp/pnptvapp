#!/usr/bin/env node
'use strict';

/**
 * repair-channel-videos-2026-11-06.js
 *
 * Fixes broken channel videos in channels 209 (PNP Latino tv) and
 * 238 (Exposed Spun Pigs).
 *
 * Actions:
 *   SOFT-DELETE  — no source available (cancelled with no asset, or local
 *                  path that no longer exists on disk):
 *                  IDs: 249, 316, 319, 452-457, 484, 222, 225, 229, 235
 *
 *   FIX-URL      — video_url is already a Mux HLS stream; extract playback
 *                  ID and mark ready: ID 259
 *
 *   RE-INGEST    — has directus_file_id; create new Mux asset via URL
 *                  ingestion and reset mux state: IDs 221, 223, 234, 238,
 *                  242, 251, 252, 258, 412, 413, 414, 415, 416, 417
 */

const path = require('path');
const BACKEND = path.resolve(__dirname, '..');

try { require('dotenv').config({ path: path.join(BACKEND, '../../.env') }); } catch {}
try { require('dotenv').config({ path: path.join(BACKEND, '../../.env.production'), override: true }); } catch {}

const { query }  = require(path.join(BACKEND, 'config/postgres'));
const Mux        = require('@mux/mux-node');

const DRY_RUN = process.argv.includes('--dry-run');

const SOFT_DELETE_IDS = [
  249,                                     // completely empty, no source
  316, 319, 452, 453, 454, 455, 456, 457, 484, // cancelled, no source
  222, 225, 229, 235,                      // waiting, local files deleted
];

const FIX_URL_IDS = [
  { id: 259, muxUrl: 'https://stream.mux.com/W8q4nl4pwg5ZNDEq2P9TatbNe600GiXJDCJqPmmc5u5s.m3u8' },
];

const RE_INGEST_IDS = [
  221, 223, 234, 238, 242, 251, 252, 258,  // errored, have directus_file_id + video_url
  412, 415, 416, 417,                      // errored, have directus_file_id only
  413, 414,                                // waiting, have directus_file_id only
];

const DIRECTUS_PUBLIC = 'https://cms.pnptv.app';

async function main() {
  console.log('\n═ repair-channel-videos-2026-11-06 ═');
  if (DRY_RUN) console.log(' MODE: DRY RUN\n');

  const mux = new Mux({
    tokenId:     process.env.MUX_TOKEN_ID,
    tokenSecret: process.env.MUX_TOKEN_SECRET,
  });

  // ── 1. Soft-delete unrecoverable videos ──────────────────────────────────
  console.log(`\n[1] Soft-deleting ${SOFT_DELETE_IDS.length} unrecoverable videos…`);
  if (!DRY_RUN) {
    const { rowCount } = await query(
      `UPDATE channel_videos
          SET status = 'removed', updated_at = NOW()
        WHERE id = ANY($1::int[])
          AND status != 'removed'`,
      [SOFT_DELETE_IDS]
    );
    console.log(`    Soft-deleted: ${rowCount} rows`);

    // Also hide any promo social_posts for these videos
    await query(
      `UPDATE social_posts sp
          SET is_deleted = true
         FROM channel_videos cv
        WHERE cv.id = ANY($1::int[])
          AND (sp.id = cv.promo_post_id OR sp.id = cv.creator_promo_post_id)`,
      [SOFT_DELETE_IDS]
    );
  } else {
    console.log('    DRY RUN — would soft-delete IDs:', SOFT_DELETE_IDS.join(', '));
  }

  // ── 2. Fix video_url Mux stream (ID 259) ─────────────────────────────────
  console.log('\n[2] Fixing Mux-stream-URL videos…');
  for (const { id, muxUrl } of FIX_URL_IDS) {
    const playbackId = muxUrl.replace('https://stream.mux.com/', '').replace('.m3u8', '');
    console.log(`    ID ${id}: setting mux_playback_id=${playbackId}`);
    if (!DRY_RUN) {
      const thumb = `https://image.mux.com/${playbackId}/thumbnail.jpg?width=320&fit_mode=preserve&percentage=25`;
      await query(
        `UPDATE channel_videos
            SET mux_playback_id  = $1,
                mux_status       = 'ready',
                thumbnail_url    = COALESCE(thumbnail_url, $2),
                status           = CASE WHEN status = 'removed' THEN status ELSE 'published' END,
                updated_at       = NOW()
          WHERE id = $3`,
        [playbackId, thumb, id]
      );
      console.log(`    ✓ ID ${id} fixed`);
    }
  }

  // ── 3. Re-ingest Directus videos into Mux via URL ────────────────────────
  console.log(`\n[3] Re-ingesting ${RE_INGEST_IDS.length} videos via Mux URL ingestion…`);

  const { rows: videoRows } = await query(
    `SELECT id, title, directus_file_id, video_url FROM channel_videos
      WHERE id = ANY($1::int[])`,
    [RE_INGEST_IDS]
  );

  let succeeded = 0;
  let failed = 0;
  for (const v of videoRows) {
    // Prefer the Directus CDN URL; fall back to stored video_url if it's HTTP(S)
    const sourceUrl = v.directus_file_id
      ? `${DIRECTUS_PUBLIC}/assets/${v.directus_file_id}`
      : (v.video_url && v.video_url.startsWith('http') ? v.video_url : null);

    if (!sourceUrl) {
      console.log(`    SKIP ID ${v.id} "${v.title}" — no resolvable URL`);
      failed++;
      continue;
    }

    console.log(`    ID ${v.id} "${v.title}" ← ${sourceUrl.slice(0, 60)}…`);

    if (DRY_RUN) {
      console.log('    DRY RUN — would create Mux asset');
      continue;
    }

    try {
      // Create a Mux asset directly from the URL.
      // Mux pulls the file from Directus at transcoding time — no piping needed.
      const asset = await mux.video.assets.create({
        input: [{ url: sourceUrl }],
        playback_policy: ['public'],
        encoding_tier: 'smart',
        // Watermark intentionally omitted on these repair ingestions — the
        // original files may already be watermarked, and double-watermarking
        // degrades quality.
      });

      const assetId     = asset.id;
      const playbackId  = asset.playback_ids?.[0]?.id ?? null;
      const muxStatus   = playbackId ? 'ready' : (asset.status === 'preparing' ? 'preparing' : 'preparing');
      const thumbUrl    = playbackId
        ? `https://image.mux.com/${playbackId}/thumbnail.jpg?width=320&fit_mode=preserve&percentage=25`
        : null;

      await query(
        `UPDATE channel_videos
            SET mux_asset_id     = $1,
                mux_playback_id  = $2,
                mux_status       = $3,
                mux_upload_id    = NULL,
                thumbnail_url    = COALESCE(thumbnail_url, $4),
                status           = CASE WHEN status = 'removed' THEN status
                                        WHEN $3 = 'ready' THEN 'published'
                                        ELSE 'processing'
                                   END,
                updated_at       = NOW()
          WHERE id = $5`,
        [assetId, playbackId, muxStatus, thumbUrl, v.id]
      );

      console.log(`    ✓ ID ${v.id} → asset=${assetId} playback=${playbackId || '(preparing)'} status=${muxStatus}`);
      succeeded++;

      // Mux rate-limit: ~5 req/s for asset creation
      await new Promise((r) => setTimeout(r, 300));
    } catch (err) {
      console.error(`    ✗ ID ${v.id} "${v.title}" FAILED: ${err.message}`);
      failed++;
    }
  }

  console.log(`\n    Re-ingest: ${succeeded} succeeded, ${failed} failed`);
  console.log('\n═ done ═\n');
  process.exit(0);
}

main().catch((err) => { console.error('Fatal:', err); process.exit(1); });
