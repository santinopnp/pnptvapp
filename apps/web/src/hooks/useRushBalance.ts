import { useCallback, useEffect, useState } from "react";
import { getWalletBalance } from "@/lib/api";
import { useAuth } from "@/hooks/useAuth";

export interface RushBalance {
  balance: number;          // total spendable in most contexts (regular only)
  regularBalance: number;   // paid Ru$h (universally spendable)
  giftedBalance: number;    // gifted Ru$h (restricted; some surfaces allow)
  loading: boolean;
  refresh: () => Promise<void>;
}

/**
 * Single source of truth for the Ru$h wallet balance in the webapp.
 *
 * Paid (regularBalance) is the amount users spend across all paid surfaces.
 * giftedBalance remains visible for surfaces that are allowed to use it
 * (e.g. live tips to Santino/Lex) but is not added to the universal balance.
 */
export function useRushBalance(): RushBalance {
  const { isAuthenticated } = useAuth();
  const [regularBalance, setRegularBalance] = useState(0);
  const [giftedBalance, setGiftedBalance] = useState(0);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    if (!isAuthenticated) { setLoading(false); return; }
    try {
      const r = await getWalletBalance().catch(() => null);
      if (r?.success) {
        setRegularBalance(r.regularBalance || 0);
        setGiftedBalance(r.giftedBalance || 0);
      }
    } finally {
      setLoading(false);
    }
  }, [isAuthenticated]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Keep balance fresh while the page is open — poll every 30 s, auth only.
  useEffect(() => {
    if (!isAuthenticated) return;
    const id = setInterval(() => { void refresh(); }, 30_000);
    return () => clearInterval(id);
  }, [refresh, isAuthenticated]);

  return {
    balance: regularBalance,
    regularBalance,
    giftedBalance,
    loading,
    refresh,
  };
}
