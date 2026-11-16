import { Link } from "react-router-dom";

interface Props {
  slot: string;
  className?: string;
}

/**
 * Tiny pill PRIME upgrade CTA. Previously sat alongside third-party ad slots;
 * retained as a reusable PNPtv-owned promotional surface. Styling is
 * intentionally minimal — a monochrome pill that reads as chrome. Two lines
 * max on the narrowest mobile viewport.
 */
export function UpgradeChip({ slot, className }: Props) {
  return (
    <div
      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[10px] font-semibold whitespace-nowrap select-none transition-opacity hover:opacity-100 opacity-70 ${className ?? ""}`}
      style={{
        background: "rgba(212, 0, 122, 0.10)",
        border: "1px solid rgba(212, 0, 122, 0.35)",
        color: "#FF6B9D",
        fontFamily: "'Roboto Mono', monospace",
      }}
    >
      <span aria-hidden="true">★</span>
      <Link
        to={`/subscribe?ref=upgrade-chip-${encodeURIComponent(slot)}`}
        style={{ color: "inherit", textDecoration: "none" }}
      >
        Upgrade to PRIME
      </Link>
    </div>
  );
}

export default UpgradeChip;
