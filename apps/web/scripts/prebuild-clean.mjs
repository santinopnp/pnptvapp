#!/usr/bin/env node
/**
 * Pre-build cleanup — runs before `vite build` when emptyOutDir is false.
 *
 * Vite's default emptyOutDir wipes dist/ which deletes every hashed chunk.
 * Users whose cached index.html references an old chunk then 404 and see a
 * blank page. We keep old hashed chunks and only wipe the files Vite will
 * regenerate (index.html, service worker, manifest).
 *
 * Also prunes dist/assets/*.{js,css} older than STALE_CHUNK_AGE_DAYS so the
 * directory doesn't grow forever.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(__dirname, "..", "dist");

const WIPE_TOP_LEVEL = [
  "index.html",
  "sw.js",
  "manifest.json",
  "robots.txt",
];

const STALE_CHUNK_AGE_DAYS = 14;

function rmIfExists(p) {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch { /* ignore */ }
}

function main() {
  if (!fs.existsSync(DIST)) {
    console.log("[prebuild-clean] no dist/ yet — nothing to clean");
    return;
  }

  for (const name of WIPE_TOP_LEVEL) {
    rmIfExists(path.join(DIST, name));
    rmIfExists(path.join(DIST, name + ".gz"));
  }

  const assets = path.join(DIST, "assets");
  if (fs.existsSync(assets)) {
    const now = Date.now();
    const cutoff = now - STALE_CHUNK_AGE_DAYS * 24 * 60 * 60 * 1000;
    let pruned = 0;
    for (const entry of fs.readdirSync(assets)) {
      const full = path.join(assets, entry);
      let stat;
      try { stat = fs.statSync(full); } catch { continue; }
      if (!stat.isFile()) continue;
      if (stat.mtimeMs < cutoff) {
        try { fs.unlinkSync(full); pruned += 1; } catch { /* ignore */ }
      }
    }
    if (pruned > 0) {
      console.log(`[prebuild-clean] pruned ${pruned} asset(s) older than ${STALE_CHUNK_AGE_DAYS}d`);
    }
  }

  console.log("[prebuild-clean] ready for vite build (old hashed chunks preserved)");
}

main();
