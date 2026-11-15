'use client';
import React, { useEffect, useState } from "react";
import { usePrivy, useWallets } from "@privy-io/react-auth";
import type { WalletWithMetadata } from "@privy-io/react-auth";
import {
  CardSummaryView,
  useGetCardsForUser,
  useSignUpForCard,
} from "@privy-io/react-auth/cards";
import type { SignUpForCardOptions } from "@privy-io/react-auth/cards";

// Sandbox mode until VITE_PRIVY_CARDS_SPENDER_ADDRESS is provided by account manager.
const CARDS_ENV = (import.meta.env.VITE_PRIVY_CARDS_SPENDER_ADDRESS
  ? "production"
  : "sandbox") as "sandbox" | "production";

// Base mainnet (production) or Base Sepolia (sandbox)
const CHAIN_ID = CARDS_ENV === "production" ? "eip155:8453" : "eip155:84532";
const ASSET = "usdc";

type CardStatus = "active" | "inactive" | "canceled" | "replaced";

interface CardEntry {
  id: string;
  status: CardStatus;
}

export default function CardPage() {
  const { ready, authenticated, user } = usePrivy();
  const { wallets } = useWallets();
  const { getCardsForUser } = useGetCardsForUser();
  const { signUp, isOpen } = useSignUpForCard();

  const [cards, setCards] = useState<CardEntry[]>([]);
  const [activeCardId, setActiveCardId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const embeddedWallet = wallets.find((w) => w.walletClientType === "privy");
  const embeddedWalletId = (user?.linkedAccounts ?? []).find(
    (a): a is WalletWithMetadata => a.type === "wallet" && (a as WalletWithMetadata).walletClientType === "privy"
  )?.id || embeddedWallet?.address || "";

  useEffect(() => {
    if (!ready || !authenticated) return;
    let cancelled = false;
    setLoading(true);
    getCardsForUser({ environment: CARDS_ENV, limit: 5 })
      .then((res) => {
        if (cancelled) return;
        const all = (res.data ?? []) as CardEntry[];
        setCards(all);
        const live = all.find((c) => c.status === "active" || c.status === "inactive");
        setActiveCardId(live?.id ?? null);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error("[Card] getCardsForUser failed", err);
        setError("Could not load card info. Please try again.");
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, authenticated]);

  const handleGetCard = async () => {
    if (!embeddedWallet) {
      setError("Your embedded wallet isn't ready yet — please wait a moment.");
      return;
    }
    setError(null);
    setStarting(true);
    try {
      const opts: SignUpForCardOptions =
        CARDS_ENV === "production"
          ? {
              environment: "production",
              walletId: embeddedWalletId,
              chainId: CHAIN_ID,
              asset: ASSET,
              spendApproval: {
                stablecoinAddress: import.meta.env.VITE_PRIVY_CARDS_STABLECOIN_ADDRESS as string,
                spenderAddress:    import.meta.env.VITE_PRIVY_CARDS_SPENDER_ADDRESS as string,
              },
            }
          : {
              environment: "sandbox",
              walletId: embeddedWalletId,
              chainId: CHAIN_ID,
              asset: ASSET,
            };

      const result = await signUp(opts);
      setActiveCardId(result.id);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes("cancel")) {
        setError("Card sign-up didn't complete. Please try again.");
      }
    } finally {
      setStarting(false);
    }
  };

  if (!ready || loading) {
    return (
      <div className="flex items-center justify-center min-h-[60vh]">
        <div className="w-8 h-8 border-2 border-pnp-accent border-t-transparent rounded-full animate-spin" aria-hidden="true" />
      </div>
    );
  }

  if (!authenticated) {
    return (
      <div className="flex items-center justify-center min-h-[60vh]">
        <p className="text-sm text-pnp-textSecondary">Sign in to manage your card.</p>
      </div>
    );
  }

  return (
    <div className="max-w-md mx-auto px-4 py-8 space-y-6">
      <div>
        <h1 className="text-xl font-bold text-pnp-textPrimary">Debit Card</h1>
        <p className="text-sm text-pnp-textSecondary mt-1">
          Spend your USDC balance anywhere Visa is accepted.
        </p>
      </div>

      {error && (
        <div
          className="flex items-start gap-3 p-4 rounded-xl border text-sm"
          style={{ background: "rgba(255,69,58,0.08)", borderColor: "rgba(255,69,58,0.25)" }}
          role="alert"
        >
          <span className="text-pnp-error">⚠</span>
          <p className="text-pnp-textSecondary">{error}</p>
        </div>
      )}

      {/* Active card view */}
      {activeCardId && !isOpen && (
        <CardSummaryView
          cardId={activeCardId}
          environment={CARDS_ENV}
          onReplaced={(newId) => setActiveCardId(newId)}
        />
      )}

      {/* No card yet */}
      {!activeCardId && !isOpen && (
        <div
          className="rounded-2xl border p-6 space-y-4 text-center"
          style={{
            background: "rgba(255,255,255,0.03)",
            borderColor: "rgba(255,255,255,0.1)",
          }}
        >
          <div className="text-4xl" aria-hidden="true">💳</div>
          <div className="space-y-1">
            <p className="font-semibold text-pnp-textPrimary">Get your PNPtv! debit card</p>
            <p className="text-sm text-pnp-textSecondary">
              A virtual Visa card funded by your USDC balance. Use it anywhere online.
            </p>
          </div>

          {!embeddedWallet && (
            <p className="text-xs text-pnp-textSecondary/70">
              Preparing your wallet…
            </p>
          )}

          <button
            type="button"
            onClick={handleGetCard}
            disabled={starting || !embeddedWallet}
            className="w-full h-12 rounded-xl font-bold text-sm text-white flex items-center justify-center gap-2 transition-all duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pnp-accent/50 disabled:opacity-50 disabled:cursor-not-allowed"
            style={{ background: "#D4007A" }}
          >
            {starting ? (
              <>
                <span className="w-4 h-4 border-2 border-white/40 border-t-white rounded-full animate-spin" aria-hidden="true" />
                Starting…
              </>
            ) : (
              "Get your card →"
            )}
          </button>

          {CARDS_ENV === "sandbox" && (
            <p className="text-[11px] text-pnp-textSecondary/50">Sandbox mode — test only</p>
          )}
        </div>
      )}

      {/* Canceled/replaced cards history */}
      {cards.filter((c) => c.status === "canceled" || c.status === "replaced").length > 0 && !isOpen && (
        <details className="text-sm text-pnp-textSecondary/60">
          <summary className="cursor-pointer hover:text-pnp-textSecondary transition-colors">
            Past cards ({cards.filter((c) => c.status === "canceled" || c.status === "replaced").length})
          </summary>
          <div className="mt-3 space-y-3">
            {cards
              .filter((c) => c.status === "canceled" || c.status === "replaced")
              .map((c) => (
                <CardSummaryView
                  key={c.id}
                  cardId={c.id}
                  environment={CARDS_ENV}
                />
              ))}
          </div>
        </details>
      )}
    </div>
  );
}
