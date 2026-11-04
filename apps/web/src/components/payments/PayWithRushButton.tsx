import { useState } from "react";
import { useI18n } from "@/lib/i18n";
import { useBuyRush } from "@/context/BuyRushContext";
import { useRushBalance } from "@/hooks/useRushBalance";
import { ApiError } from "@/lib/api";

interface PayWithRushButtonProps {
  /** Price in USD. Used to estimate Ru$h cost and to suggest a top-up package. */
  priceUsd: number;
  /** Ru$h cost for this purchase. Computed server-side from priceUsd × 6 (rounded). */
  rushCost: number;
  /** Debit call. Must resolve on success; must reject with ApiError(status=402) on INSUFFICIENT_FUNDS. */
  onPay: () => Promise<void>;
  /** Called after the payment call resolves successfully. */
  onSuccess?: () => void;
  /** Label override. */
  label?: string;
  /** Visual variant. */
  variant?: "primary" | "secondary";
  /** Compact height for tight rows. */
  compact?: boolean;
  /** Disable the button externally (e.g. form invalid). */
  disabled?: boolean;
}

/**
 * Standard "Pay with Ru$h" button. Handles the spendable-balance check,
 * triggers onPay, and on 402 INSUFFICIENT_FUNDS opens the global BuyRushModal
 * with the shortfall pre-selected.
 *
 * Does NOT itself compute the Ru$h cost — the backend owns that. The button
 * uses rushCost only to render the amount and gate the click.
 */
export function PayWithRushButton({
  priceUsd,
  rushCost,
  onPay,
  onSuccess,
  label,
  variant = "secondary",
  compact = false,
  disabled = false,
}: PayWithRushButtonProps) {
  const t = useI18n();
  const es = t.lang === "es";
  const { regularBalance, loading: balanceLoading, refresh } = useRushBalance();
  const { open: openBuyRush } = useBuyRush();
  const [paying, setPaying] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const insufficient = !balanceLoading && regularBalance < rushCost;

  const handleClick = async () => {
    if (paying || disabled) return;
    setErr(null);

    if (insufficient) {
      openBuyRush({ suggestedUsd: priceUsd });
      return;
    }

    setPaying(true);
    try {
      await onPay();
      await refresh();
      onSuccess?.();
    } catch (e) {
      if (e instanceof ApiError && e.status === 402) {
        openBuyRush({ suggestedUsd: priceUsd });
        setErr(null);
      } else {
        setErr(e instanceof Error ? e.message : "Payment failed");
      }
    } finally {
      setPaying(false);
    }
  };

  const palette = variant === "primary"
    ? { bg: "linear-gradient(135deg, #D4007A, #E69138)", color: "#fff", border: "transparent" }
    : { bg: "rgba(212,0,122,0.12)", color: "#F3A8CC", border: "rgba(212,0,122,0.4)" };

  const baseLabel = label ?? (
    insufficient
      ? (es ? `Añadir Ru$h · $${priceUsd.toFixed(2)}` : `Add Ru$h · $${priceUsd.toFixed(2)}`)
      : (es ? `Pagar con ${rushCost} Ru$h` : `Pay with ${rushCost} Ru$h`)
  );

  return (
    <div className="space-y-1.5">
      <button
        type="button"
        onClick={handleClick}
        disabled={disabled || paying || balanceLoading}
        className={`w-full rounded-xl text-sm font-semibold transition-opacity hover:opacity-90 disabled:opacity-40 ${compact ? "py-2" : "py-2.5"}`}
        style={{
          background: palette.bg,
          color: palette.color,
          border: `1px solid ${palette.border}`,
        }}
      >
        {paying
          ? (es ? "Procesando…" : "Processing…")
          : baseLabel}
      </button>
      {err && (
        <p className="text-[11px] px-1" style={{ color: "#FF6B6B" }}>
          {err}
        </p>
      )}
      {!insufficient && !balanceLoading && (
        <p className="text-[10px] text-center" style={{ color: "var(--pnp-text-secondary, #8E8E93)" }}>
          {es
            ? `Saldo: ${regularBalance.toLocaleString()} Ru$h`
            : `Balance: ${regularBalance.toLocaleString()} Ru$h`}
        </p>
      )}
    </div>
  );
}
