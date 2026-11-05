import { useEffect, useMemo, useRef } from "react";
import { router } from "@/router";
import { useAuth } from "@/hooks/useAuth";
import { useRushBalance } from "@/hooks/useRushBalance";
import { useBuyRush } from "@/context/BuyRushContext";
import { useBookCall } from "@/context/BookCallContext";

interface CategoryMenuProps {
  open: boolean;
  onClose: () => void;
}

interface CategoryTile {
  id: "memberships" | "calls" | "rush";
  label: string;
  sublabel: string;
  status?: string;
  gradient: string;
  glyph: string;
  onTap: () => void;
}

/**
 * Bottom-sheet category launcher opened from the 💎 FAB.
 * Three tiles → Memberships, Private Calls, Ru$h — each hands off to its
 * existing provider / route instead of duplicating UI.
 */
export function CategoryMenu({ open, onClose }: CategoryMenuProps) {
  // CategoryMenu renders as a sibling of <RouterProvider> (via
  // CategoryLauncherProvider), so useNavigate() would throw. Use the imperative
  // router.navigate() instead — same pattern as the incoming-call overlay.
  const { user, isAuthenticated } = useAuth();
  const { regularBalance } = useRushBalance();
  const buyRush = useBuyRush();
  const bookCall = useBookCall();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const firstTileRef = useRef<HTMLButtonElement | null>(null);

  // Focus trap: focus first tile on open, restore to trigger on close.
  useEffect(() => {
    if (!open) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    firstTileRef.current?.focus();
    return () => previouslyFocused?.focus();
  }, [open]);

  // Escape closes.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const tiles: CategoryTile[] = useMemo(() => {
    const membershipStatus = user?.isLifetimePrime
      ? "PRIME · Lifetime"
      : user?.label === "PRIME"
      ? "PRIME active"
      : user?.label === "BASIC"
      ? "BASIC · upgrade to PRIME"
      : "Unlock everything";

    const rushStatus =
      typeof regularBalance === "number"
        ? `${regularBalance.toLocaleString()} Ru$h ready`
        : "Load your stash";

    return [
      {
        id: "memberships",
        label: "Inner circle",
        sublabel: "Memberships",
        status: membershipStatus,
        gradient: "linear-gradient(135deg, #D4007A 0%, #E69138 100%)",
        glyph: "❖",
        onTap: () => {
          onClose();
          router.navigate("/subscribe");
        },
      },
      {
        id: "calls",
        label: "Book your man",
        sublabel: "Private Calls",
        status: "Face-to-face · on your schedule",
        gradient: "linear-gradient(135deg, #7c3aed 0%, #D4007A 100%)",
        glyph: "📞",
        onTap: () => {
          onClose();
          bookCall.open();
        },
      },
      {
        id: "rush",
        label: "Fuel the night",
        sublabel: "Ru$h",
        status: rushStatus,
        gradient: "linear-gradient(135deg, #E69138 0%, #FFB94A 100%)",
        glyph: "💎",
        onTap: () => {
          onClose();
          buyRush.open();
        },
      },
    ];
  }, [user?.isLifetimePrime, user?.label, regularBalance, onClose, bookCall, buyRush]);

  if (!open) return null;

  // Not signed in → punt to login; most downstream flows require auth anyway.
  const signInRequired = !isAuthenticated;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end justify-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby="category-menu-title"
    >
      {/* Scrim */}
      <button
        type="button"
        aria-label="Close menu"
        onClick={onClose}
        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
        style={{ animation: "catMenuFadeIn 180ms ease-out" }}
      />

      {/* Sheet */}
      <div
        ref={panelRef}
        className="relative w-full max-w-md mx-auto rounded-t-3xl px-5 pt-3 pb-[max(env(safe-area-inset-bottom),20px)]"
        style={{
          background: "linear-gradient(180deg, rgba(16,16,22,0.98) 0%, rgba(10,10,14,0.98) 100%)",
          border: "1px solid rgba(255,255,255,0.08)",
          borderBottom: "none",
          boxShadow: "0 -20px 60px -10px rgba(212,0,122,0.35), 0 -2px 20px rgba(0,0,0,0.6)",
          animation: "catMenuSlideUp 260ms cubic-bezier(0.34, 1.56, 0.64, 1)",
        }}
      >
        {/* Grabber */}
        <div className="flex justify-center pb-3" aria-hidden="true">
          <div className="h-1.5 w-10 rounded-full" style={{ background: "rgba(255,255,255,0.18)" }} />
        </div>

        <h2 id="category-menu-title" className="text-white text-xl font-bold px-1 pb-1">
          What's it tonight?
        </h2>
        <p className="text-white/55 text-sm px-1 pb-4">Pick your way in.</p>

        <div className="flex flex-col gap-3">
          {tiles.map((tile, idx) => (
            <button
              key={tile.id}
              ref={idx === 0 ? firstTileRef : undefined}
              type="button"
              onClick={tile.onTap}
              className="group relative flex items-center gap-4 rounded-2xl px-4 py-3.5 text-left transition active:scale-[0.98]"
              style={{
                background: "rgba(255,255,255,0.04)",
                border: "1px solid rgba(255,255,255,0.08)",
              }}
              aria-label={`${tile.label} — ${tile.sublabel}`}
            >
              <span
                aria-hidden="true"
                className="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-xl text-2xl"
                style={{
                  background: tile.gradient,
                  boxShadow: "0 6px 20px -8px rgba(212,0,122,0.55)",
                }}
              >
                {tile.glyph}
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-white text-base font-semibold">{tile.label}</span>
                <span className="truncate text-white/50 text-xs uppercase tracking-wide">{tile.sublabel}</span>
                {tile.status && (
                  <span className="truncate text-white/70 text-sm mt-0.5">{tile.status}</span>
                )}
              </span>
              <span aria-hidden="true" className="text-white/35 text-xl">›</span>
            </button>
          ))}
        </div>

        {signInRequired && (
          <p className="text-white/50 text-xs text-center pt-4">
            Sign in first — each option needs your account.
          </p>
        )}
      </div>

      <style>{`
        @keyframes catMenuFadeIn { from { opacity: 0 } to { opacity: 1 } }
        @keyframes catMenuSlideUp { from { transform: translateY(100%) } to { transform: translateY(0) } }
      `}</style>
    </div>
  );
}
