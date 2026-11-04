import { useEffect, useMemo, useState } from "react";
import { Modal } from "@/components/Modal";
import { useI18n } from "@/lib/i18n";
import { getTokenPackages, type TokenPackage } from "@/lib/api";

interface BuyRushModalProps {
  open: boolean;
  onClose: () => void;
  /** Suggest a package by USD amount (closest match wins). */
  suggestedUsd?: number;
  /** Suggest a specific package by id. */
  initialPackageId?: string;
  /** Called after we redirect to /checkout?type=tokens — balance refresh happens on return. */
  onContinue?: () => void;
}

const BASE_RATE = 6; // 6 Ru$h = $1
const DEFAULT_USD = [25, 50, 100, 250, 500];

export function BuyRushModal({
  open,
  onClose,
  suggestedUsd,
  initialPackageId,
  onContinue,
}: BuyRushModalProps) {
  const t = useI18n();
  const es = t.lang === "es";

  const [packages, setPackages] = useState<TokenPackage[]>([]);
  const [loadingPackages, setLoadingPackages] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoadingPackages(true);
    getTokenPackages()
      .then((r) => {
        if (cancelled) return;
        setPackages(r.packages || []);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingPackages(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  // Build the display tiles. Prefer live packages; fall back to the default
  // USD ladder so the modal still functions when the catalog endpoint is slow.
  const tiles = useMemo(() => {
    if (packages.length > 0) {
      return packages.map((p) => ({
        id: p.id,
        usd: p.usd,
        rush: p.tokens,
        bonus: p.bonus || 0,
      }));
    }
    return DEFAULT_USD.map((usd) => ({
      id: `fallback_${usd}`,
      usd,
      rush: usd * BASE_RATE,
      bonus: 0,
    }));
  }, [packages]);

  // Pick an initial selection when opened:
  //   1. explicit initialPackageId
  //   2. closest package by suggestedUsd
  //   3. smallest tile
  useEffect(() => {
    if (!open) return;
    if (initialPackageId) {
      setSelectedId(initialPackageId);
      return;
    }
    if (suggestedUsd && tiles.length > 0) {
      const best = tiles.reduce((acc, t) =>
        Math.abs(t.usd - suggestedUsd) < Math.abs(acc.usd - suggestedUsd) ? t : acc
      );
      setSelectedId(best.id);
      return;
    }
    if (tiles.length > 0) setSelectedId(tiles[0].id);
  }, [open, initialPackageId, suggestedUsd, tiles]);

  const handleContinue = () => {
    const pkgQs = selectedId && !selectedId.startsWith("fallback_")
      ? `&pkg=${encodeURIComponent(selectedId)}`
      : "";
    const returnPath = encodeURIComponent(window.location.pathname + window.location.search);
    onContinue?.();
    window.location.href = `/checkout?type=tokens${pkgQs}&return=${returnPath}`;
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      ariaLabel={es ? "Comprar Ru$h" : "Buy Ru$h"}
      panelClassName="w-full max-w-md rounded-3xl overflow-hidden"
    >
      <div
        className="p-5 space-y-4"
        style={{
          background: "var(--pnp-surface, #1e1e1e)",
          border: "1px solid var(--pnp-border, #2a2a2a)",
        }}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold text-white">
              {es ? "Añade Ru$h a tu cuenta" : "Top up Ru$h"}
            </h2>
            <p className="text-[12px] mt-0.5" style={{ color: "var(--pnp-text-secondary, #8E8E93)" }}>
              {es
                ? "Úsalo para suscripciones, llamadas, propinas y más."
                : "Spend it on subs, calls, tips and more."}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={es ? "Cerrar" : "Close"}
            className="text-white/60 hover:text-white text-lg shrink-0"
          >
            ×
          </button>
        </div>

        {suggestedUsd && (
          <div
            className="rounded-xl px-3 py-2 text-[12px] flex items-center gap-2"
            style={{ background: "rgba(212,0,122,0.12)", border: "1px solid rgba(212,0,122,0.3)", color: "#F3A8CC" }}
          >
            <span aria-hidden>ℹ</span>
            <span>
              {es
                ? `Esto cubre tu compra actual (~$${suggestedUsd.toFixed(0)}).`
                : `This covers your current purchase (~$${suggestedUsd.toFixed(0)}).`}
            </span>
          </div>
        )}

        {loadingPackages ? (
          <div className="grid grid-cols-2 gap-2.5">
            {Array.from({ length: 4 }).map((_, i) => (
              <div
                key={i}
                className="h-24 rounded-xl animate-pulse"
                style={{ background: "rgba(255,255,255,0.05)" }}
              />
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2.5">
            {tiles.map((tile) => {
              const picked = selectedId === tile.id;
              return (
                <button
                  key={tile.id}
                  type="button"
                  onClick={() => setSelectedId(tile.id)}
                  className="rounded-xl p-3 text-left transition-transform active:scale-[0.98]"
                  style={{
                    background: picked ? "rgba(212,0,122,0.15)" : "rgba(255,255,255,0.04)",
                    border: `1px solid ${picked ? "#D4007A" : "rgba(255,255,255,0.07)"}`,
                  }}
                >
                  <p className="text-base font-bold text-white leading-tight">
                    {tile.rush.toLocaleString()} Ru$h
                  </p>
                  <p className="text-[11px]" style={{ color: "var(--pnp-text-secondary, #8E8E93)" }}>
                    ${tile.usd.toFixed(0)}{tile.bonus > 0 && ` · +${tile.bonus}%`}
                  </p>
                </button>
              );
            })}
          </div>
        )}

        <button
          type="button"
          onClick={handleContinue}
          disabled={!selectedId}
          className="w-full py-3 rounded-xl text-sm font-bold text-white transition-opacity hover:opacity-90 disabled:opacity-40"
          style={{ background: "linear-gradient(135deg, #D4007A, #E69138)" }}
        >
          {es ? "Continuar al pago" : "Continue to checkout"}
        </button>

        <p className="text-[10px] text-center" style={{ color: "var(--pnp-text-secondary, #8E8E93)" }}>
          {es
            ? "Pago con tarjeta, Apple Pay, Google Pay o cripto."
            : "Pay with card, Apple Pay, Google Pay or crypto."}
        </p>
      </div>
    </Modal>
  );
}
