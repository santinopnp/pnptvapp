import React, { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { subscribeToPush } from "@/lib/pushNotifications";
import { shouldShowInstallPill } from "./InstallPill";
import { useExternalPathname, isExcludedFromFloatingUI } from "@/hooks/useExternalPathname";

const DISMISS_KEY = "pnptv:push-pill-dismissed";
const DISMISS_FOREVER_KEY = "pnptv:push-pill-dismissed-forever";
const DISMISS_DAYS = 3;        // was 7 — 2026-11-13: shorten so dismissers see it sooner
const MOUNT_DELAY_MS = 8_000;  // was 60_000 — catch users during first interactions

function isPushSupported(): boolean {
  if (typeof window === "undefined") return false;
  return "Notification" in window && "serviceWorker" in navigator && "PushManager" in window;
}

function isDismissed(): boolean {
  try {
    if (localStorage.getItem(DISMISS_FOREVER_KEY)) return true;
    const until = localStorage.getItem(DISMISS_KEY);
    if (!until) return false;
    return Date.now() < Number(until);
  } catch {
    return false;
  }
}

function setDismissed(days: number) {
  try {
    localStorage.setItem(DISMISS_KEY, String(Date.now() + days * 24 * 60 * 60 * 1000));
  } catch {
    /* ignore */
  }
}

function setDismissedForever() {
  try {
    localStorage.setItem(DISMISS_FOREVER_KEY, "1");
  } catch {
    /* ignore */
  }
}

const BellIcon = ({ className }: { className?: string }) => (
  <svg
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={2.2}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
    <path d="M13.73 21a2 2 0 0 1-3.46 0" />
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

const CheckIcon = ({ className }: { className?: string }) => (
  <svg
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={3}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M5 13l4 4L19 7" />
  </svg>
);

type State = "idle" | "asking" | "granted" | "blocked";

export function PushNotificationPill() {
  const t = useI18n();
  const pathname = useExternalPathname();
  const [eligibleAt, setEligibleAt] = useState<number | null>(null);
  const [installPillActive, setInstallPillActive] = useState<boolean>(false);
  const [state, setState] = useState<State>("idle");
  const [tick, setTick] = useState(0); // forces re-eval when storage changes
  const [rewardToast, setRewardToast] = useState(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Mount timer: only become eligible after MOUNT_DELAY_MS on the app.
  useEffect(() => {
    if (!isPushSupported()) return;
    const id = setTimeout(async () => {
      // If browser already granted permission but subscription is gone (e.g. VAPID
      // rotation), silently re-subscribe without showing the pill.
      if (typeof Notification !== "undefined" && Notification.permission === "granted") {
        try {
          const reg = await navigator.serviceWorker.ready;
          const existing = await reg.pushManager.getSubscription();
          if (!existing) {
            // Re-subscribe silently — user already said yes
            await subscribeToPush();
          }
        } catch { /* non-fatal */ }
        return; // don't show pill for granted users
      }
      if (typeof Notification !== "undefined" && Notification.permission === "denied") return;
      setEligibleAt(Date.now());
    }, MOUNT_DELAY_MS);
    return () => clearTimeout(id);
  }, []);

  // Re-evaluate InstallPill precedence periodically (its state may flip when
  // beforeinstallprompt fires after this component mounts).
  useEffect(() => {
    const evalNow = () => setInstallPillActive(shouldShowInstallPill());
    evalNow();
    const id = setInterval(evalNow, 2_000);
    return () => clearInterval(id);
  }, [tick]);

  // Re-evaluate when window regains focus (user may have changed perms).
  useEffect(() => {
    const onVis = () => setTick((n) => n + 1);
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", onVis);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("focus", onVis);
    };
  }, []);

  // ESC closes
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  useEffect(() => () => {
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);

  const canRender = (() => {
    if (isExcludedFromFloatingUI(pathname)) return false;
    if (!isPushSupported()) return false;
    if (typeof Notification === "undefined") return false;
    if (Notification.permission !== "default") return false;
    if (isDismissed()) return false;
    if (eligibleAt === null) return false;
    if (installPillActive) return false;
    return true;
  })();

  // One-touch: tap pill → permission request fires immediately, no sheet.
  const handlePillClick = useCallback(async () => {
    if (state === "asking") return;
    setState("asking");
    try {
      const result = await subscribeToPush();
      if (result.ok) {
        setState("granted");
        setDismissedForever();
        if (result.tokensAwarded > 0) {
          setRewardToast(true);
          if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
          toastTimerRef.current = setTimeout(() => setRewardToast(false), 4000);
        }
        if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
        closeTimerRef.current = setTimeout(() => setTick((n) => n + 1), 1800);
      } else {
        if (typeof Notification !== "undefined" && Notification.permission === "denied") {
          setState("blocked");
          if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
          closeTimerRef.current = setTimeout(() => {
            setDismissed(DISMISS_DAYS);
            setState("idle");
            setTick((n) => n + 1);
          }, 3500);
        } else {
          setDismissed(DISMISS_DAYS);
          setState("idle");
          setTick((n) => n + 1);
        }
      }
    } catch {
      setDismissed(DISMISS_DAYS);
      setState("idle");
      setTick((n) => n + 1);
    }
  }, [state]);

  const handlePillDismiss = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      setDismissed(DISMISS_DAYS);
      setTick((n) => n + 1);
    },
    []
  );

  if (!canRender) return null;

  return (
    <>
      {/* Floating pill — left of InstallPill on wide screens, stacks above on narrow.
          InstallPill sits at right-4 with width ~140px; we offset push pill by
          ~160px on >=sm and stack vertically (bottom +56px) on smaller screens. */}
      <div
        className="fixed right-4 bottom-[152px] sm:right-[180px] sm:bottom-6 z-[180] flex items-center gap-1.5 animate-fade-in-up"
        data-testid="push-pill"
      >
        <button
          type="button"
          onClick={handlePillClick}
          disabled={state === "asking"}
          aria-label={t.notifications.pushPillAria}
          className="flex items-center gap-2 h-11 pl-3.5 pr-4 rounded-full shadow-2xl text-white font-semibold text-sm transition-all active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 focus-visible:ring-offset-2 focus-visible:ring-offset-pnp-bg border border-white/15 disabled:opacity-70"
          style={{
            background: state === "granted"
              ? "linear-gradient(135deg, rgba(34,197,94,0.95), rgba(16,185,129,0.95))"
              : state === "blocked"
              ? "linear-gradient(135deg, rgba(239,68,68,0.95), rgba(185,28,28,0.95))"
              : "linear-gradient(135deg, rgba(212,0,122,0.95), rgba(123,97,255,0.95))",
          }}
        >
          {state === "granted" ? (
            <CheckIcon className="w-4 h-4" />
          ) : state === "asking" ? (
            <span className="w-4 h-4 border-2 border-white/40 border-t-white rounded-full animate-spin" />
          ) : (
            <BellIcon className="w-4 h-4" />
          )}
          <span>
            {state === "granted"
              ? (t.notifications.pushSheetGrantedTitle || "✓ Alerts on")
              : state === "asking"
              ? "..."
              : state === "blocked"
              ? "Blocked — allow in settings"
              : t.notifications.pushPillLabel}
          </span>
        </button>
        {state !== "asking" && state !== "granted" && (
          <button
            type="button"
            onClick={handlePillDismiss}
            aria-label={t.notifications.pushPillClose}
            className="h-7 w-7 -ml-1 -mt-7 rounded-full bg-black/70 border border-white/15 text-white/80 hover:text-white hover:bg-black/90 transition-colors flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
          >
            <XIcon className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {rewardToast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-24 left-1/2 -translate-x-1/2 z-[9999] px-5 py-3 rounded-2xl shadow-2xl text-white text-sm font-semibold text-center pointer-events-none animate-fade-in-up border border-white/15"
          style={{ background: "linear-gradient(135deg, rgba(212,0,122,0.95), rgba(123,97,255,0.95))" }}
        >
          {t.notifications.pushOptinRewardToast}
        </div>
      )}
    </>
  );
}

export default PushNotificationPill;
