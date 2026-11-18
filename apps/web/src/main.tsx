import React from "react";
import ReactDOM from "react-dom/client";
import * as Sentry from "@sentry/react";
import App from "./App";
import "./styles/globals.css";
// build: 2026-11-07

// crypto.randomUUID polyfill — iOS Safari <15.4 and some in-app browsers lack it.
// Without this, App.tsx / MainStageProvider crash on first render.
if (typeof crypto !== "undefined" && typeof (crypto as Crypto).randomUUID !== "function") {
  (crypto as Crypto & { randomUUID: () => `${string}-${string}-${string}-${string}-${string}` }).randomUUID = function randomUUID() {
    const bytes = new Uint8Array(16);
    (crypto.getRandomValues || ((b: Uint8Array) => { for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256); return b; }))(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` as `${string}-${string}-${string}-${string}-${string}`;
  };
}

if (import.meta.env.VITE_SENTRY_DSN) {
  Sentry.init({
    dsn: import.meta.env.VITE_SENTRY_DSN as string,
    environment: import.meta.env.MODE,
    tracesSampleRate: 0.05,
  });
}

const REALTIME_SESSION_KEY = "pnptv:active-realtime-session";
const SW_UPDATE_PENDING_KEY = "pnptv:sw-update-pending";

async function clearClientCaches() {
  if ("serviceWorker" in navigator) {
    const regs = await navigator.serviceWorker.getRegistrations();
    await Promise.all(regs.map((reg) => reg.unregister()));
  }
  if ("caches" in window) {
    const keys = await caches.keys();
    await Promise.all(keys.map((key) => caches.delete(key)));
  }
}

function hasActiveRealtimeSession(): boolean {
  try {
    return !!sessionStorage.getItem(REALTIME_SESSION_KEY);
  } catch {
    return false;
  }
}

function markSwUpdatePending(): void {
  try {
    sessionStorage.setItem(SW_UPDATE_PENDING_KEY, "1");
  } catch {
    // ignore storage failures
  }
}

function clearSwUpdatePending(): void {
  try {
    sessionStorage.removeItem(SW_UPDATE_PENDING_KEY);
  } catch {
    // ignore storage failures
  }
}

function dispatchSwUpdateStatus(status: string): void {
  try {
    window.dispatchEvent(new CustomEvent("pnptv:sw-update-status", { detail: { status } }));
  } catch {
    // ignore event dispatch failures
  }
}

const url = new URL(window.location.href);
const resetInProgress = url.searchParams.get("update") === "1" || url.searchParams.get("reset") === "1";
if (resetInProgress) {
  let redirectFired = false;
  const doRedirect = () => {
    if (redirectFired) return;
    redirectFired = true;
    try { sessionStorage.removeItem("pnptv:stale-chunk-reload"); } catch {}
    url.searchParams.delete("update");
    url.searchParams.delete("reset");
    window.location.replace(url.toString());
  };
  // 3-second hard ceiling — if clearClientCaches hangs (some WebViews block
  // getRegistrations()), we redirect anyway rather than leaving a blank page.
  const safetyTimer = window.setTimeout(doRedirect, 3000);
  clearClientCaches()
    .catch(() => undefined)
    .finally(() => {
      window.clearTimeout(safetyTimer);
      doRedirect();
    });
  document.documentElement.style.background = "#0a0a14";
  document.body.innerHTML = "";
}

// Stale-chunk recovery. Users whose cached index.html references a chunk
// hash that no longer exists (deployed-over) hit 404s on dynamic import.
// We detect three variants (SDK event, uncaught error, uncaught rejection)
// and reload once with ?update=1 so main.tsx's reset flow at the top clears
// the SW + browser caches before re-fetching a fresh index.html.
const STALE_RELOAD_FLAG = "pnptv:stale-chunk-reload";
const STALE_RELOAD_TTL_MS = 60_000;

function markReloadAttempt(): boolean {
  // Returns true if we should reload now, false if we already tried within TTL.
  try {
    const raw = sessionStorage.getItem(STALE_RELOAD_FLAG);
    if (raw) {
      const ts = Number(raw);
      if (Number.isFinite(ts) && Date.now() - ts < STALE_RELOAD_TTL_MS) return false;
    }
    sessionStorage.setItem(STALE_RELOAD_FLAG, String(Date.now()));
  } catch {
    // Storage disabled — allow the reload anyway, better than a blank page.
  }
  return true;
}

function reloadForStaleChunk(): void {
  if (!markReloadAttempt()) return;
  clearClientCaches()
    .catch(() => undefined)
    .finally(() => {
      const retryUrl = new URL(window.location.href);
      retryUrl.searchParams.set("update", "1");
      window.location.replace(retryUrl.toString());
    });
}

function isStaleChunkMessage(message: string, file: string): boolean {
  if (!message && !file) return false;
  const m = message.toLowerCase();
  // Message patterns across Chrome/Firefox/Safari/WebKit.
  if (m.includes("failed to fetch dynamically imported module")) return true;
  if (m.includes("importing a module script failed")) return true;
  if (m.includes("error loading dynamically imported module")) return true;
  if (m.includes("unable to preload css")) return true;
  if (file.includes("/assets/") && (m.includes("unexpected token") || m.includes("syntaxerror"))) return true;
  // Chat-* chunk-specific legacy guard (kept from prior implementation).
  if (file.includes("/assets/Chat-") && (m.includes("before initialization") || m.includes("is not defined"))) return true;
  return false;
}

// Vite 4.4+ emits this when a dynamic import chunk fails to load (stale build hash).
window.addEventListener("vite:preloadError", () => {
  reloadForStaleChunk();
});

// Uncaught synchronous errors — e.g. a module script that 404'd and the parser
// failed to resolve its referenced symbols.
window.addEventListener("error", (event) => {
  const message = String(event.error?.message || event.message || "");
  const file = String(event.filename || "");
  if (isStaleChunkMessage(message, file)) {
    reloadForStaleChunk();
  }
});

// Uncaught promise rejections — dynamic import() rejects rather than throws,
// so React's lazy() and route-level lazy loads land here.
window.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason as { message?: unknown; name?: unknown; url?: unknown } | null | undefined;
  const message = String(reason?.message ?? event.reason ?? "");
  const url = String(reason?.url ?? "");
  if (isStaleChunkMessage(message, url)) {
    reloadForStaleChunk();
  }
});

// ── Patch DOM to prevent "removeChild" / "insertBefore" crashes ──────────────
// Browser extensions (Google Translate, ad blockers, etc.) and PWA chrome can
// mutate the DOM outside of React. When React later tries to reconcile, it
// calls removeChild/insertBefore on a node whose children have shifted, causing
// "NotFoundError: The node to be removed is not a child of this node."
// This patch makes those calls no-ops when the child doesn't belong to the parent.
if (typeof Node !== "undefined") {
  const origRemoveChild = Node.prototype.removeChild;
  Node.prototype.removeChild = function <T extends Node>(child: T): T {
    if (child.parentNode !== this) {
      console.warn("[DOM patch] removeChild: node is not a child, skipping", child);
      return child;
    }
    return origRemoveChild.call(this, child) as T;
  };

  const origInsertBefore = Node.prototype.insertBefore;
  Node.prototype.insertBefore = function <T extends Node>(newNode: T, refNode: Node | null): T {
    if (refNode && refNode.parentNode !== this) {
      console.warn("[DOM patch] insertBefore: ref node is not a child, appending instead", refNode);
      return origInsertBefore.call(this, newNode, null) as T;
    }
    return origInsertBefore.call(this, newNode, refNode) as T;
  };
}

// Lock orientation to portrait (works for installed PWAs)
try { (screen.orientation as any)?.lock?.("portrait").catch(() => {}); } catch {}

if (!resetInProgress) {
  try {
    ReactDOM.createRoot(document.getElementById("root")!).render(
      <React.StrictMode>
        <App />
      </React.StrictMode>
    );
  } catch (err) {
    const w = window as unknown as { __pnptvShowBootError?: (r: string) => void };
    if (typeof w.__pnptvShowBootError === "function") w.__pnptvShowBootError("render-throw");
    throw err;
  }
}

// Hide splash screen after React mounts.
// rAF is ideal but can be throttled in background tabs and some embedded WebViews
// (Telegram Desktop on Windows, older in-app browsers). A 2s setTimeout fallback
// ensures the splash always clears even when rAF is delayed — avoids the 15s boot
// failure watchdog firing on a healthy app that just painted slowly.
if (!resetInProgress) {
  const hideSplash = () => {
    const splash = document.getElementById("splash");
    if (splash && !splash.classList.contains("hide")) {
      splash.classList.add("hide");
      setTimeout(() => splash.remove(), 500);
    }
  };
  requestAnimationFrame(hideSplash);
  setTimeout(hideSplash, 2000);
}

// ── Service Worker update detection (forced-update modal) ──
// When a new SW finishes installing, dispatch pnptv:update-available so the
// non-dismissible UpdateAvailableModal renders and forces the user to reload.
// The modal itself posts SKIP_WAITING when the user taps "Update now"; the
// controllerchange handler below then reloads the page.

// Keys shared with UpdateAvailableModal for once-daily low-traffic gating
const UPDATE_FIRST_SEEN_KEY = "pnptv:update-first-seen";
const UPDATE_DISMISSED_DATE_KEY = "pnptv:update-dismissed-date";

function shouldShowUpdateNow(): boolean {
  try {
    // Suppress if user already dismissed today
    if (localStorage.getItem(UPDATE_DISMISSED_DATE_KEY) === new Date().toDateString()) return false;
    // Force after 3 days of pending (prevents indefinite deferral)
    const firstSeen = localStorage.getItem(UPDATE_FIRST_SEEN_KEY);
    if (firstSeen && Date.now() - parseInt(firstSeen, 10) >= 3 * 86_400_000) return true;
    // Only prompt during low-traffic window: 3am–6am local time
    const h = new Date().getHours();
    return h >= 3 && h < 6;
  } catch {
    return true; // storage unavailable → fail open
  }
}

if (!resetInProgress && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).then((reg) => {
    let announced = false;

    const announceWaitingWorker = (origin: string) => {
      if (!reg.waiting) return;
      if (announced) return;
      // Record when we first detected this pending update
      try {
        if (!localStorage.getItem(UPDATE_FIRST_SEEN_KEY)) {
          localStorage.setItem(UPDATE_FIRST_SEEN_KEY, String(Date.now()));
        }
      } catch { /* ignore */ }
      if (!shouldShowUpdateNow()) return; // defer until low-traffic window
      announced = true;
      markSwUpdatePending();
      dispatchSwUpdateStatus(`${origin}-prompt`);
      window.dispatchEvent(new Event("pnptv:update-available"));
    };

    // Poll for updates every 10 min while the tab is open
    setInterval(() => {
      reg.update();
      if (reg.waiting) announceWaitingWorker("poll");
    }, 600_000);

    // Check for updates immediately when the user returns to the tab
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        reg.update().then(() => {
          if (reg.waiting) announceWaitingWorker("visibility");
        }).catch(() => {});
      }
    });

    const watchInstalling = (sw: ServiceWorker) => {
      sw.addEventListener("statechange", () => {
        if (sw.state === "installed" && navigator.serviceWorker.controller) {
          announceWaitingWorker("installed");
        }
      });
    };

    if (reg.waiting) announceWaitingWorker("initial");
    if (reg.installing) watchInstalling(reg.installing);
    reg.addEventListener("updatefound", () => {
      if (reg.installing) watchInstalling(reg.installing);
    });
  });

  // controllerchange fires after SKIP_WAITING — always reload to activate new SW.
  let refreshing = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!refreshing) {
      refreshing = true;
      clearSwUpdatePending();
      dispatchSwUpdateStatus("controllerchange-reload");
      window.location.reload();
    }
  });
}
