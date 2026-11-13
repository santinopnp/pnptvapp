import React, { useEffect, useState, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "@/hooks/useAuth";
import { useI18n } from "@/lib/i18n";

type FlashStatus = {
  active: boolean;
  ends_at?: string;
  price?: number;
  offer_id?: string;
  plan_id?: string;
};

const DISMISS_KEY = "pnptv:flash50:dismissed";

function formatCountdown(ms: number, es: boolean): string {
  if (ms <= 0) return es ? "0 min" : "0m";
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

export function FlashOfferBanner() {
  const { isAuthenticated } = useAuth();
  const t = useI18n();
  const navigate = useNavigate();
  const es = t.lang === "es";

  const [status, setStatus] = useState<FlashStatus | null>(null);
  const [dismissed, setDismissed] = useState<boolean>(() => {
    try { return sessionStorage.getItem(DISMISS_KEY) === "1"; } catch { return false; }
  });
  const [now, setNow] = useState(Date.now());

  // Poll once on mount + every 60s so the banner appears/disappears without a reload.
  useEffect(() => {
    if (!isAuthenticated) return;
    let cancelled = false;
    const fetchStatus = () => {
      const url = `${import.meta.env.VITE_API_URL || "https://pnptv.app"}/api/webapp/flash50/status`;
      fetch(url, { credentials: "include" })
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => { if (!cancelled) setStatus(data); })
        .catch(() => {});
    };
    fetchStatus();
    const id = setInterval(fetchStatus, 60_000);
    return () => { cancelled = true; clearInterval(id); };
  }, [isAuthenticated]);

  // Countdown tick — every second so the last minute feels real
  useEffect(() => {
    if (!status?.active) return;
    const id = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [status?.active]);

  const dismiss = useCallback(() => {
    setDismissed(true);
    try { sessionStorage.setItem(DISMISS_KEY, "1"); } catch { /* ignore */ }
  }, []);

  if (!isAuthenticated || !status?.active || dismissed) return null;

  const endsMs   = status.ends_at ? new Date(status.ends_at).getTime() : 0;
  const remaining = endsMs - now;
  if (remaining <= 0) return null;

  const countdown = formatCountdown(remaining, es);

  return (
    <div
      className="fixed top-0 left-0 right-0 z-[260] flex items-center gap-2 px-3 py-2 shadow-lg"
      style={{
        background: "linear-gradient(90deg, #D4007A 0%, #7B61FF 50%, #D4007A 100%)",
        backgroundSize: "200% 100%",
        animation: "flashBannerShimmer 6s linear infinite",
        borderBottom: "1px solid rgba(255,255,255,0.15)",
      }}
      data-testid="flash50-banner"
    >
      <style>{`@keyframes flashBannerShimmer { 0% {background-position: 0% 50%;} 100% {background-position: 200% 50%;} }`}</style>
      <span className="text-lg sm:text-xl flex-shrink-0" aria-hidden>⚡</span>
      <div className="flex-1 min-w-0 leading-tight">
        <p className="m-0 text-[12px] sm:text-sm font-bold text-white truncate">
          {es ? "FLASH · PRIME de por vida $50" : "FLASH · Lifetime PRIME $50"}
        </p>
        <p className="m-0 text-[10px] sm:text-xs text-white/85 tabular-nums">
          {es ? `Termina en ${countdown}` : `Ends in ${countdown}`}
        </p>
      </div>
      <button
        type="button"
        onClick={() => navigate("/subscribe?offer=flash50")}
        className="flex-shrink-0 px-3 py-1.5 rounded-full text-[11px] sm:text-xs font-bold text-pnp-bg bg-white hover:bg-white/95 active:scale-95 transition-all shadow"
        style={{ color: "#1a0a1e" }}
      >
        {es ? "Reclamar →" : "Claim →"}
      </button>
      <button
        type="button"
        onClick={dismiss}
        aria-label={es ? "Cerrar" : "Dismiss"}
        className="flex-shrink-0 text-white/70 hover:text-white text-base leading-none px-1"
      >
        ×
      </button>
    </div>
  );
}

export default FlashOfferBanner;
