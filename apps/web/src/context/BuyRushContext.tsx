import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { BuyRushModal } from "@/components/payments/BuyRushModal";

interface BuyRushOpenOptions {
  suggestedUsd?: number;
  initialPackageId?: string;
  onContinue?: () => void;
}

interface BuyRushContextValue {
  open: (opts?: BuyRushOpenOptions) => void;
  close: () => void;
  isOpen: boolean;
}

const BuyRushContext = createContext<BuyRushContextValue | null>(null);

/**
 * Provider that owns a single, app-wide BuyRushModal instance. Any component
 * can trigger the modal via useBuyRush(). This is how surfaces hand off to
 * the top-up flow when a user hits insufficient-balance on a Ru$h debit.
 */
export function BuyRushProvider({ children }: { children: ReactNode }) {
  const [isOpen, setIsOpen] = useState(false);
  const [opts, setOpts] = useState<BuyRushOpenOptions>({});

  const open = useCallback((o: BuyRushOpenOptions = {}) => {
    setOpts(o);
    setIsOpen(true);
  }, []);

  const close = useCallback(() => setIsOpen(false), []);

  return (
    <BuyRushContext.Provider value={{ open, close, isOpen }}>
      {children}
      <BuyRushModal
        open={isOpen}
        onClose={close}
        suggestedUsd={opts.suggestedUsd}
        initialPackageId={opts.initialPackageId}
        onContinue={opts.onContinue}
      />
    </BuyRushContext.Provider>
  );
}

export function useBuyRush(): BuyRushContextValue {
  const ctx = useContext(BuyRushContext);
  if (!ctx) {
    // Fallback: hard-navigate to the checkout page. Keeps components resilient
    // if a tree is rendered outside the provider during migration.
    return {
      isOpen: false,
      close: () => {},
      open: () => {
        window.location.href = "/checkout?type=tokens&return=" + encodeURIComponent(window.location.pathname + window.location.search);
      },
    };
  }
  return ctx;
}
