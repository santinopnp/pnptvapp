/**
 * IosPwaInstallBanner
 *
 * Sticky bottom banner shown exclusively on iOS devices (iPhone / iPad) when
 * the site is NOT running in PWA standalone mode. Guides the user through
 * the Safari "Add to Home Screen" flow, which is a prerequisite for push
 * notifications on iOS 16.4+.
 *
 * Logic:
 *  - Only renders on iOS, non-standalone, after a 15 s delay.
 *  - Hidden if the user is already subscribed to push (they already installed).
 *  - Dismissed for 14 days via localStorage; respects the excluded-path list
 *    shared by InstallPill / PushNotificationPill.
 */

import React, { useEffect, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { isIOSSafariNotInstalled, isStandalonePWA } from "@/hooks/useInstallPrompt";
import {
  useExternalPathname,
  isExcludedFromFloatingUI,
} from "@/hooks/useExternalPathname";

// ── Constants ────────────────────────────────────────────────────────────────

const DISMISS_KEY = "pnptv:ios-pwa-banner:dismissed";
const DISMISS_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const MOUNT_DELAY_MS = 15_000;

// ── Helpers ──────────────────────────────────────────────────────────────────

function isDismissed(): boolean {
  try {
    const until = localStorage.getItem(DISMISS_KEY);
    if (!until) return false;
    return Date.now() < Number(until);
  } catch {
    return false;
  }
}

function setDismissed() {
  try {
    localStorage.setItem(DISMISS_KEY, String(Date.now() + DISMISS_MS));
  } catch {
    /* ignore — private browsing */
  }
}

/** Returns true when the user already has an active push subscription. */
async function isAlreadySubscribed(): Promise<boolean> {
  try {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) return false;
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    return sub !== null;
  } catch {
    return false;
  }
}

// ── Icons ────────────────────────────────────────────────────────────────────

const ShareIcon = ({ className }: { className?: string }) => (
  <svg
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.9}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7" />
    <polyline points="16 6 12 2 8 6" />
    <line x1="12" y1="2" x2="12" y2="15" />
  </svg>
);

const XIcon = ({ className }: { className?: string }) => (
  <svg
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={2.4}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </svg>
);

/** Small upward-pointing chevron to hint at the Safari share button. */
const ArrowUpIcon = ({ className }: { className?: string }) => (
  <svg
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={2.4}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <polyline points="18 15 12 9 6 15" />
  </svg>
);

// ── Component ────────────────────────────────────────────────────────────────

export function IosPwaInstallBanner() {
  const { lang } = useI18n();
  const pathname = useExternalPathname();

  const [visible, setVisible] = useState(false);
  const [mounted, setMounted] = useState(false); // controls CSS slide-up
  const dismissedRef = useRef(false);

  // Eligibility check runs once after MOUNT_DELAY_MS. Async because we need
  // to query pushManager which is promise-based.
  useEffect(() => {
    // Quick synchronous gates — bail early to avoid scheduling the timer.
    if (isExcludedFromFloatingUI(pathname)) return;
    if (!isIOSSafariNotInstalled()) return; // not iOS, or already standalone
    if (isStandalonePWA()) return;
    if (isDismissed()) return;

    let cancelled = false;
    const timer = setTimeout(async () => {
      if (cancelled) return;
      // Re-check path in case user navigated during the delay.
      if (isExcludedFromFloatingUI(window.location.pathname)) return;
      // Skip if user already has push (they went through the flow on another visit).
      const subscribed = await isAlreadySubscribed();
      if (cancelled || subscribed) return;
      // Final dismissal check (storage could have been written during delay).
      if (isDismissed()) return;
      setVisible(true);
      // Slight rAF delay so the initial transform is painted before we
      // flip mounted=true (triggering the CSS transition).
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (!cancelled) setMounted(true);
        });
      });
    }, MOUNT_DELAY_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // Intentionally only on mount — we don't re-evaluate when pathname changes
    // mid-session. If the user navigates to an excluded path, the render guard
    // below will hide it without a flicker.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleDismiss = () => {
    if (dismissedRef.current) return;
    dismissedRef.current = true;
    setMounted(false);
    // Wait for the slide-down animation to finish before unmounting.
    setTimeout(() => setVisible(false), 320);
    setDismissed();
  };

  // Runtime path guard: hide on excluded pages even if the banner is showing.
  if (!visible || isExcludedFromFloatingUI(pathname)) return null;

  const isEs = lang === "es";

  const title = isEs ? "Agregar a pantalla de inicio" : "Add to Home Screen";
  const body = isEs
    ? 'Toca Compartir → "Agregar a inicio" → activa alertas ⚡'
    : 'Tap Share → "Add to Home Screen" → unlock ⚡ flash alerts';
  const closeLabel = isEs ? "Cerrar aviso" : "Dismiss";

  return (
    <div
      role="banner"
      aria-label={title}
      style={{
        position: "fixed",
        bottom: 0,
        left: 0,
        right: 0,
        zIndex: 200,
        // Slide-up on mount / slide-down on dismiss.
        transform: mounted ? "translateY(0)" : "translateY(100%)",
        transition: "transform 0.3s cubic-bezier(0.32, 0.72, 0, 1)",
        willChange: "transform",
        background: "rgba(18,13,20,0.97)",
        borderTop: "1px solid rgba(255,255,255,0.08)",
        // Safe-area inset so the content clears iPhone home-indicator.
        paddingBottom: "env(safe-area-inset-bottom, 0px)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "12px",
          padding: "12px 16px",
        }}
      >
        {/* Left icon */}
        <div
          style={{
            flexShrink: 0,
            width: 36,
            height: 36,
            borderRadius: "50%",
            background: "linear-gradient(135deg, rgba(212,0,122,0.18), rgba(123,97,255,0.18))",
            border: "1px solid rgba(255,255,255,0.1)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            color: "rgba(212,0,122,0.9)",
          }}
        >
          <ShareIcon className="w-5 h-5" />
        </div>

        {/* Text block */}
        <div style={{ flex: 1, minWidth: 0 }}>
          <p
            style={{
              margin: 0,
              fontSize: 13,
              fontWeight: 700,
              color: "#ffffff",
              lineHeight: "1.3",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {title}
          </p>
          <p
            style={{
              margin: "2px 0 0",
              fontSize: 11,
              fontWeight: 400,
              color: "rgba(255,255,255,0.55)",
              lineHeight: "1.35",
              overflow: "hidden",
              display: "-webkit-box",
              WebkitLineClamp: 2,
              WebkitBoxOrient: "vertical",
            }}
          >
            {body}
          </p>
        </div>

        {/* Arrow pointing up — hints at the Safari share button at the bottom of the screen */}
        <div
          aria-hidden="true"
          style={{
            flexShrink: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 2,
          }}
        >
          <ArrowUpIcon className="w-4 h-4 text-[rgba(212,0,122,0.7)]" />
          <span
            style={{
              fontSize: 9,
              fontWeight: 600,
              color: "rgba(212,0,122,0.6)",
              letterSpacing: "0.03em",
              textTransform: "uppercase",
            }}
          >
            Share
          </span>
        </div>

        {/* Dismiss button */}
        <button
          type="button"
          onClick={handleDismiss}
          aria-label={closeLabel}
          style={{
            flexShrink: 0,
            width: 28,
            height: 28,
            borderRadius: "50%",
            background: "rgba(255,255,255,0.07)",
            border: "1px solid rgba(255,255,255,0.1)",
            color: "rgba(255,255,255,0.5)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            cursor: "pointer",
            padding: 0,
            transition: "background 0.15s, color 0.15s",
          }}
          onMouseEnter={(e) => {
            (e.currentTarget as HTMLButtonElement).style.background = "rgba(255,255,255,0.14)";
            (e.currentTarget as HTMLButtonElement).style.color = "rgba(255,255,255,0.9)";
          }}
          onMouseLeave={(e) => {
            (e.currentTarget as HTMLButtonElement).style.background = "rgba(255,255,255,0.07)";
            (e.currentTarget as HTMLButtonElement).style.color = "rgba(255,255,255,0.5)";
          }}
        >
          <XIcon className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}

export default IosPwaInstallBanner;
