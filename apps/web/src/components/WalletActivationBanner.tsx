import { useState, useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { useI18n } from "@/lib/i18n";
import { getWalletOffer, type WalletOfferResponse } from "@/lib/api";

const DISMISS_KEY = "pnptv:walletOfferDismissed";

/** Returns the number of whole days between now and the given ISO date string.
 *  Returns null if the date is in the past or unparseable. */
function daysUntil(isoDate: string): number | null {
  try {
    const ms = new Date(isoDate).getTime() - Date.now();
    if (!Number.isFinite(ms) || ms <= 0) return null;
    return Math.floor(ms / (1000 * 60 * 60 * 24));
  } catch {
    return null;
  }
}

function formatBalance(usd: number): string {
  return usd % 1 === 0 ? `$${usd}` : `$${usd.toFixed(2)}`;
}

export function WalletActivationBanner() {
  const t = useI18n();
  const navigate = useNavigate();
  const es = t.lang === "es";

  const [offer, setOffer] = useState<WalletOfferResponse | null>(null);
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(DISMISS_KEY) === "true";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    if (dismissed) return;
    getWalletOffer()
      .then((data) => {
        if (data.tier !== null) setOffer(data);
      })
      .catch(() => {
        // Non-critical — render nothing on failure
      });
  }, [dismissed]);

  const handleDismiss = () => {
    setDismissed(true);
    try {
      localStorage.setItem(DISMISS_KEY, "true");
    } catch {
      // Private browsing — dismiss is session-only
    }
  };

  const handleCta = () => {
    if (!offer?.deepLink) return;
    navigate(offer.deepLink);
  };

  if (dismissed || !offer || offer.tier === null) return null;

  const isGold = offer.tier === "gold";
  const balanceLabel = offer.balanceUsd != null ? formatBalance(offer.balanceUsd) : "";
  const days = offer.expiresAt ? daysUntil(offer.expiresAt) : null;

  const expiryLabel = (() => {
    if (days === null) return null;
    if (days === 0) return es ? "Expira hoy" : "Expires today";
    if (days === 1) return es ? "Expira mañana" : "Expires tomorrow";
    return es ? `Expira en ${days} días` : `Expires in ${days} days`;
  })();

  // Gold variant strings
  const goldHeadline = es
    ? `Tu wallet tiene ${balanceLabel} — desbloquea PRIME Anual por $29.99`
    : `Your wallet has ${balanceLabel} — unlock PRIME Annual for $29.99`;
  const goldSubtext = es
    ? "Solo esta semana · 70% descuento · Sin tarjeta"
    : "This week only · 70% off · No card needed";
  const goldCta = es ? "Activar PRIME →" : "Activate PRIME →";

  // Silver variant strings
  const silverHeadline = es
    ? `Tu wallet tiene ${balanceLabel} — obtén tokens Rush 2×`
    : `Your wallet has ${balanceLabel} — get 2× Rush tokens`;
  const silverSubtext = es
    ? "Solo esta semana · 12 tokens por $1 · Duplica todo"
    : "This week only · 12 tokens per $1 · Double everything";
  const silverCta = es ? "Duplicar mis Rush →" : "Double my Rush →";

  const headline = isGold ? goldHeadline : silverHeadline;
  const subtext = isGold ? goldSubtext : silverSubtext;
  const ctaLabel = isGold ? goldCta : silverCta;
  const icon = isGold ? "💎" : "💫";
  const dismissLabel = es ? "Cerrar" : "Dismiss";

  return (
    <div
      role="region"
      aria-label={es ? "Oferta de activación de wallet" : "Wallet activation offer"}
      aria-live="polite"
      className="relative w-full mb-4"
    >
      {/* Gold: amber/gold gradient border glow. Silver: purple/indigo. */}
      <div
        className={[
          "relative flex items-center gap-3 rounded-xl px-4 py-3 overflow-hidden",
          isGold
            ? "border border-yellow-500/40"
            : "border border-indigo-500/40",
        ].join(" ")}
        style={{
          background: isGold
            ? "linear-gradient(100deg, rgba(28,20,0,0.97) 0%, rgba(42,28,0,0.97) 50%, rgba(30,22,0,0.97) 100%)"
            : "linear-gradient(100deg, rgba(16,12,36,0.97) 0%, rgba(26,18,54,0.97) 50%, rgba(18,14,40,0.97) 100%)",
        }}
      >
        {/* Shimmer overlay — purely decorative */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 rounded-xl opacity-20"
          style={{
            background: isGold
              ? "linear-gradient(135deg, rgba(251,191,36,0.3) 0%, transparent 50%, rgba(245,158,11,0.15) 100%)"
              : "linear-gradient(135deg, rgba(99,102,241,0.3) 0%, transparent 50%, rgba(139,92,246,0.15) 100%)",
          }}
        />

        {/* Icon */}
        <span
          aria-hidden="true"
          className="flex-shrink-0 text-2xl leading-none select-none"
        >
          {icon}
        </span>

        {/* Text block */}
        <div className="flex-1 min-w-0">
          <p className="m-0 text-sm font-bold text-white leading-snug break-words">
            {headline}
          </p>
          <p
            className="m-0 text-xs mt-0.5 leading-snug break-words"
            style={{ color: isGold ? "rgba(251,191,36,0.85)" : "rgba(165,180,252,0.85)" }}
          >
            {subtext}
          </p>
          {expiryLabel && (
            <p
              className="m-0 text-[10px] mt-1 font-medium"
              style={{ color: "rgba(255,255,255,0.45)" }}
            >
              {expiryLabel}
            </p>
          )}
        </div>

        {/* CTA button */}
        <button
          type="button"
          onClick={handleCta}
          className="flex-shrink-0 px-3.5 py-2 rounded-lg text-xs font-bold text-white min-h-[44px] min-w-[44px] flex items-center justify-center transition-opacity duration-150 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
          style={{
            background: isGold
              ? "linear-gradient(135deg, #D97706, #F59E0B)"
              : "linear-gradient(135deg, #6366F1, #8B5CF6)",
          }}
        >
          {ctaLabel}
        </button>

        {/* Dismiss button */}
        <button
          type="button"
          onClick={handleDismiss}
          aria-label={dismissLabel}
          className="flex-shrink-0 w-7 h-7 min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full text-white/40 hover:text-white/80 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/30"
        >
          <span aria-hidden="true" className="text-lg leading-none">×</span>
        </button>
      </div>
    </div>
  );
}
