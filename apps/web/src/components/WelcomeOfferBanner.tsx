import React, { useEffect, useState, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "@/hooks/useAuth";
import { useI18n } from "@/lib/i18n";

type OfferStatus = {
  eligible: boolean;
  expires_at?: string;
  price?: number;
  offer_id?: string;
  plan_id?: string;
};

const DISMISS_KEY = "pnptv:welcome50:dismissed";

function formatCountdown(ms: number): string {
  if (ms <= 0) return "0m";
  const totalMin = Math.floor(ms / 60_000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function WelcomeOfferBanner() {
  const { isAuthenticated } = useAuth();
  const t = useI18n();
  const navigate = useNavigate();
  const es = t.lang === "es";

  const [status, setStatus]       = useState<OfferStatus | null>(null);
  const [dismissed, setDismissed] = useState<boolean>(() => {
    try { return sessionStorage.getItem(DISMISS_KEY) === "1"; } catch { return false; }
  });
  const [now, setNow]             = useState(Date.now());

  useEffect(() => {
    if (!isAuthenticated) return;
    const url = `${import.meta.env.VITE_API_URL || "https://pnptv.app"}/api/webapp/me/welcome-offer`;
    fetch(url, { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => setStatus(data))
      .catch(() => setStatus(null));
  }, [isAuthenticated]);

  useEffect(() => {
    if (!status?.eligible) return;
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [status?.eligible]);

  // Mark seen once the banner actually renders (to suppress the cron reminder).
  useEffect(() => {
    if (!status?.eligible || dismissed) return;
    const url = `${import.meta.env.VITE_API_URL || "https://pnptv.app"}/api/webapp/me/welcome-offer/seen`;
    fetch(url, { method: "POST", credentials: "include" }).catch(() => {});
  }, [status?.eligible, dismissed]);

  const dismiss = useCallback(() => {
    setDismissed(true);
    try { sessionStorage.setItem(DISMISS_KEY, "1"); } catch { /* ignore */ }
  }, []);

  if (!isAuthenticated || !status?.eligible || dismissed) return null;

  const expiresMs  = status.expires_at ? new Date(status.expires_at).getTime() : 0;
  const remaining  = expiresMs - now;
  if (remaining <= 0) return null;

  const countdown = formatCountdown(remaining);

  return (
    <div
      className="mb-4 rounded-xl p-3 flex items-center gap-3"
      style={{
        background: "linear-gradient(90deg, rgba(212,0,122,0.14), rgba(123,97,255,0.14))",
        border: "1px solid rgba(212,0,122,0.35)",
      }}
    >
      <div style={{ fontSize: 22 }}>🎁</div>
      <div className="flex-1 min-w-0">
        <p className="m-0 text-sm font-bold text-white truncate">
          {es ? `Regalo de bienvenida · PRIME de por vida $50` : `Welcome gift · Lifetime PRIME $50`}
        </p>
        <p className="m-0 text-xs mt-0.5" style={{ color: "rgba(255,255,255,0.75)" }}>
          {es ? `Expira en ${countdown}` : `Expires in ${countdown}`}
        </p>
      </div>
      <button
        type="button"
        onClick={() => navigate("/subscribe?offer=welcome50")}
        className="px-3.5 py-2 rounded-lg text-xs font-bold text-white flex-shrink-0"
        style={{ background: "linear-gradient(135deg, #D4007A, #7B61FF)" }}
      >
        {es ? "Reclamar →" : "Claim →"}
      </button>
      <button
        type="button"
        onClick={dismiss}
        aria-label={es ? "Cerrar" : "Dismiss"}
        className="text-white/50 hover:text-white/90 text-lg leading-none flex-shrink-0"
        style={{ padding: "4px 6px" }}
      >
        ×
      </button>
    </div>
  );
}

export default WelcomeOfferBanner;
