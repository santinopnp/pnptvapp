import React, { useCallback, useEffect, useRef, useState } from "react";
import { subscribeToPush } from "@/lib/pushNotifications";

const INTERSTITIAL_KEY = "pnptv:push:interstitial-v2";
const SHOW_DELAY_MS = 3_000;

function isPushSupported(): boolean {
  if (typeof window === "undefined") return false;
  return "PushManager" in window && "Notification" in window && "serviceWorker" in navigator;
}

function isIosNonPwa(): boolean {
  if (typeof window === "undefined") return false;
  const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent);
  const isStandalone = (window.navigator as unknown as { standalone?: boolean }).standalone;
  return isIos && !isStandalone;
}

function isDismissed(): boolean {
  try {
    return !!localStorage.getItem(INTERSTITIAL_KEY);
  } catch {
    return false;
  }
}

function markDismissed(): void {
  try {
    localStorage.setItem(INTERSTITIAL_KEY, "1");
  } catch {
    /* ignore */
  }
}

function isSpanish(): boolean {
  try {
    return localStorage.getItem("pnptv:lang") === "es";
  } catch {
    return false;
  }
}

type State = "idle" | "asking" | "granted" | "blocked";

interface Props {
  isAuthenticated: boolean;
}

export function PushInterstitial({ isAuthenticated }: Props) {
  const [visible, setVisible] = useState(false);
  const [state, setState] = useState<State>("idle");
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const es = isSpanish();

  useEffect(() => {
    if (!isAuthenticated) return;
    if (!isPushSupported()) return;
    if (isIosNonPwa()) return;
    if (isDismissed()) return;
    // "granted" + active subscription = nothing to do
    // "granted" + NO subscription = VAPID rotation victim; PushNotificationPill handles
    // the silent re-subscribe, so skip the interstitial in both granted cases.
    if (typeof Notification !== "undefined" && Notification.permission === "granted") return;

    const id = setTimeout(() => {
      if (typeof Notification !== "undefined" && Notification.permission === "granted") return;
      if (isDismissed()) return;
      setVisible(true);
    }, SHOW_DELAY_MS);

    return () => clearTimeout(id);
  }, [isAuthenticated]);

  // ESC to dismiss
  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") handleDismiss();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [visible]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => {
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
  }, []);

  const handleDismiss = useCallback(() => {
    markDismissed();
    setVisible(false);
  }, []);

  const handleEnable = useCallback(async () => {
    setState("asking");
    try {
      const ok = await subscribeToPush();
      if (ok) {
        setState("granted");
        markDismissed();
        if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
        closeTimerRef.current = setTimeout(() => {
          setVisible(false);
        }, 1800);
      } else {
        if (typeof Notification !== "undefined" && Notification.permission === "denied") {
          setState("blocked");
          markDismissed();
        } else {
          // User dismissed native prompt without blocking — just close
          markDismissed();
          setVisible(false);
        }
      }
    } catch {
      markDismissed();
      setVisible(false);
    }
  }, []);

  const handleBlockedClose = useCallback(() => {
    setVisible(false);
  }, []);

  if (!visible) return null;

  const title =
    state === "granted"
      ? es ? "¡Alertas activadas!" : "Alerts enabled!"
      : state === "blocked"
        ? es ? "Notificaciones bloqueadas" : "Notifications blocked"
        : es ? "Sé el primero en cada flash" : "Be first for every flash drop";

  const body =
    state === "granted"
      ? es
        ? "Estás dentro. Serás el primero en saber."
        : "You're in. You'll be the first to know."
      : state === "blocked"
        ? es
          ? "Desbloquea las notificaciones en la configuración de tu navegador y regresa."
          : "Unblock notifications in your browser settings and come back."
        : es
          ? "Las ofertas flash llegan a push 30s antes que al inbox. Activa alertas — solo te avisamos para lo importante."
          : "Flash sales go to push subscribers 30 seconds before the inbox. Enable alerts — we only ping you for the big stuff.";

  const enableLabel = es ? "⚡ Activar alertas" : "⚡ Enable alerts";
  const maybeLaterLabel = es ? "Quizás después" : "Maybe later";
  const enablingLabel = es ? "Activando…" : "Enabling…";
  const okLabel = es ? "Entendido" : "Got it";

  return (
    <div
      className="fixed inset-0 z-[9991] flex items-end sm:items-center justify-center bg-black/70 backdrop-blur-sm px-4 pb-safe-or-4 sm:pb-0"
      role="dialog"
      aria-modal="true"
      aria-labelledby="push-interstitial-title"
      onClick={() => {
        if (state !== "asking") handleDismiss();
      }}
    >
      <div
        className="w-full max-w-[480px] rounded-2xl px-6 py-7 space-y-5 shadow-2xl animate-slide-in-bottom"
        style={{
          background: "#1a1020",
          border: "1px solid rgba(255,255,255,0.06)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Icon */}
        <div className="flex justify-center">
          <div
            className="w-16 h-16 rounded-full flex items-center justify-center text-3xl"
            style={{
              background:
                state === "granted"
                  ? "rgba(34,197,94,0.15)"
                  : state === "blocked"
                    ? "rgba(239,68,68,0.15)"
                    : "rgba(251,191,36,0.12)",
            }}
            aria-hidden="true"
          >
            {state === "granted" ? "✅" : state === "blocked" ? "🔕" : "⚡"}
          </div>
        </div>

        {/* Text */}
        <div className="text-center space-y-2">
          <h2
            id="push-interstitial-title"
            className="text-xl font-bold text-white leading-snug"
          >
            {title}
          </h2>
          <p className="text-sm text-white/60 leading-relaxed">{body}</p>
        </div>

        {/* Actions */}
        {state === "idle" || state === "asking" ? (
          <div className="space-y-2.5 pt-1">
            <button
              type="button"
              onClick={handleEnable}
              disabled={state === "asking"}
              className="w-full py-3.5 rounded-xl font-bold text-sm text-white disabled:opacity-50 transition-all active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-[#1a1020]"
              style={{
                background: state === "asking"
                  ? "rgba(251,191,36,0.4)"
                  : "linear-gradient(135deg, #f59e0b, #d97706)",
                boxShadow: state === "asking" ? "none" : "0 4px 24px rgba(245,158,11,0.35)",
              }}
            >
              {state === "asking" ? enablingLabel : enableLabel}
            </button>
            <button
              type="button"
              onClick={handleDismiss}
              disabled={state === "asking"}
              className="w-full py-2.5 rounded-xl text-sm font-medium text-white/40 hover:text-white/60 transition-colors disabled:opacity-30 focus-visible:outline-none"
            >
              {maybeLaterLabel}
            </button>
          </div>
        ) : state === "blocked" ? (
          <button
            type="button"
            onClick={handleBlockedClose}
            className="w-full py-3.5 rounded-xl font-semibold text-sm text-white/80 border border-white/10 hover:border-white/20 hover:text-white transition-all active:scale-[0.98] focus-visible:outline-none"
          >
            {okLabel}
          </button>
        ) : null}
      </div>
    </div>
  );
}

export default PushInterstitial;
