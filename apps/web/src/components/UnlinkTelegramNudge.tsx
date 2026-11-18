import { useEffect, useState } from "react";
import { useAuth } from "@/hooks/useAuth";

const DISMISS_KEY = "pnptv:unlinkTgNudgeDismissed";
const CAMPAIGN = "unlink-tg-d0";
const DEEP_LINK = `/settings/account?focus=email&campaign=${CAMPAIGN}`;
const MODAL_ACTIVE_AT = Date.parse("2026-12-02T00:00:00Z");

function isTelegramLoginMethod(method: string | null | undefined): boolean {
  if (!method) return true;
  const m = method.toLowerCase();
  return m === "mini_app" || m === "telegram" || m === "telegram_handoff" || m === "deep_link";
}

export function UnlinkTelegramNudge() {
  const { user, isAuthenticated } = useAuth();
  const [dismissed, setDismissed] = useState(() => {
    try {
      return sessionStorage.getItem(DISMISS_KEY) === "true";
    } catch {
      return false;
    }
  });

  const [modalActive, setModalActive] = useState(Date.now() >= MODAL_ACTIVE_AT);
  useEffect(() => {
    if (modalActive) return;
    const msUntil = MODAL_ACTIVE_AT - Date.now();
    if (msUntil <= 0 || msUntil > 2_147_000_000) return;
    const id = window.setTimeout(() => setModalActive(true), msUntil);
    return () => window.clearTimeout(id);
  }, [modalActive]);

  if (!isAuthenticated || !user) return null;
  const emailMissing = !user.email || !user.email.trim();
  if (!emailMissing) return null;
  if (!isTelegramLoginMethod(user.lastLoginMethod)) return null;

  const handleDismiss = () => {
    setDismissed(true);
    try {
      sessionStorage.setItem(DISMISS_KEY, "true");
    } catch {
      /* private browsing */
    }
  };

  const handleCta = () => {
    window.location.assign(DEEP_LINK);
  };

  if (modalActive) {
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="unlink-tg-title"
        className="fixed inset-0 z-[1000] flex items-center justify-center px-4"
        style={{ background: "rgba(0,0,0,0.78)" }}
      >
        <div
          className="w-full max-w-md rounded-2xl border border-indigo-500/40 p-6 shadow-2xl"
          style={{
            background:
              "linear-gradient(135deg, rgba(16,12,36,0.98) 0%, rgba(32,20,60,0.98) 100%)",
          }}
        >
          <h2
            id="unlink-tg-title"
            className="m-0 text-xl font-black text-white leading-tight"
          >
            Add your email to keep your account
          </h2>
          <p className="mt-3 text-sm text-white/80 leading-snug">
            We're moving sign-in to email so your account stays with you —
            even if you change Telegram. Add your email now and we'll drop
            <span className="font-bold text-amber-300"> +50 Ru$h</span> into your wallet.
          </p>
          <button
            type="button"
            onClick={handleCta}
            className="mt-5 w-full rounded-xl px-4 py-3 text-sm font-bold text-white min-h-[48px] transition-opacity duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/30"
            style={{
              background: "linear-gradient(135deg, #6366F1, #8B5CF6)",
            }}
          >
            Add my email →
          </button>
          <p className="mt-3 text-[11px] text-white/40 text-center leading-snug">
            Takes 20 seconds. No verification required to start.
          </p>
        </div>
      </div>
    );
  }

  if (dismissed) return null;

  return (
    <div
      role="region"
      aria-label="Add your email"
      className="relative w-full mb-4"
    >
      <div
        className="relative flex items-center gap-3 rounded-xl px-4 py-3 border border-indigo-500/40 overflow-hidden"
        style={{
          background:
            "linear-gradient(100deg, rgba(16,12,36,0.97) 0%, rgba(26,18,54,0.97) 50%, rgba(18,14,40,0.97) 100%)",
        }}
      >
        <span aria-hidden="true" className="flex-shrink-0 text-2xl leading-none select-none">
          ✉️
        </span>
        <div className="flex-1 min-w-0">
          <p className="m-0 text-sm font-bold text-white leading-snug break-words">
            Add your email — keep your account forever
          </p>
          <p
            className="m-0 text-xs mt-0.5 leading-snug break-words"
            style={{ color: "rgba(165,180,252,0.85)" }}
          >
            Sign-in is moving to email. Add yours now for{" "}
            <span className="font-bold text-amber-300">+50 Ru$h</span>.
          </p>
        </div>
        <button
          type="button"
          onClick={handleCta}
          className="flex-shrink-0 px-3.5 py-2 rounded-lg text-xs font-bold text-white min-h-[44px] min-w-[44px] flex items-center justify-center transition-opacity duration-150 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/30"
          style={{
            background: "linear-gradient(135deg, #6366F1, #8B5CF6)",
          }}
        >
          Add email →
        </button>
        <button
          type="button"
          onClick={handleDismiss}
          aria-label="Dismiss"
          className="flex-shrink-0 w-7 h-7 min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full text-white/40 hover:text-white/80 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/30"
        >
          <span aria-hidden="true" className="text-lg leading-none">×</span>
        </button>
      </div>
    </div>
  );
}
