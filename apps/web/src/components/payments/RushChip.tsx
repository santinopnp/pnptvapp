import { useBuyRush } from "@/context/BuyRushContext";
import { useRushBalance } from "@/hooks/useRushBalance";
import { useI18n } from "@/lib/i18n";

/**
 * Persistent topbar/header chip: shows the user's spendable Ru$h balance and
 * opens the global BuyRushModal on tap. Primary discoverability surface for
 * users who want to top up without being in the middle of a payment flow.
 */
export function RushChip({ compact = true }: { compact?: boolean }) {
  const t = useI18n();
  const es = t.lang === "es";
  const { regularBalance, loading } = useRushBalance();
  const { open } = useBuyRush();

  const display = loading ? "…" : regularBalance.toLocaleString();

  return (
    <button
      type="button"
      onClick={() => open()}
      aria-label={es ? "Comprar Ru$h" : "Buy Ru$h"}
      className={`relative flex items-center gap-1 rounded-full font-bold transition-transform active:scale-95 ${
        compact ? "h-7 px-2 text-[11px]" : "h-9 px-3 text-xs"
      }`}
      style={{
        background: "linear-gradient(135deg, rgba(212,0,122,0.18), rgba(230,145,56,0.18))",
        border: "1px solid rgba(212,0,122,0.45)",
        color: "#F3A8CC",
      }}
    >
      <span aria-hidden>💎</span>
      <span>{display}</span>
      <span
        className="ml-0.5 flex items-center justify-center rounded-full text-white font-black leading-none"
        style={{
          background: "linear-gradient(135deg, #D4007A, #E69138)",
          width: compact ? 14 : 16,
          height: compact ? 14 : 16,
          fontSize: compact ? 10 : 12,
        }}
        aria-hidden
      >
        +
      </span>
    </button>
  );
}
