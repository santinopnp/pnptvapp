import { createContext, Suspense, lazy, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { getFeaturedPerformers, type FeaturedPerformer } from "@/lib/api";
import type { CreatorCardCreator } from "@/components/creators/CreatorCard";

const BookCallModal = lazy(() =>
  import("@/components/creators/BookCallModal").then((m) => ({ default: m.BookCallModal }))
);

interface BookCallOpenOptions {
  /** Pre-select a creator (skip SELECT_MODEL). When omitted, the picker step runs. */
  creator?: CreatorCardCreator;
  /** When true, skip the package-selection step. */
  skipPackageStep?: boolean;
  /** Pre-select a duration (minutes). Pair with `skipPackageStep` to go straight to slot-pick. */
  initialDuration?: number;
}

interface BookCallContextValue {
  open: (opts?: BookCallOpenOptions) => void;
  close: () => void;
  isOpen: boolean;
}

const BookCallContext = createContext<BookCallContextValue | null>(null);

const EMPTY_CREATOR: CreatorCardCreator = {
  id: "",
  username: "",
  photo_url: null,
  creator_type: "full_time",
  creator_price_usd: 0,
};

/**
 * Provider mirroring BuyRushContext: owns a single app-wide BookCallModal instance.
 * `useBookCall().open()` without a creator shows the performer-picker step.
 * `useBookCall().open({ creator: {...} })` jumps straight to package/slot selection.
 */
export function BookCallProvider({ children }: { children: ReactNode }) {
  const [isOpen, setIsOpen] = useState(false);
  const [opts, setOpts] = useState<BookCallOpenOptions>({});
  const [performers, setPerformers] = useState<FeaturedPerformer[]>([]);

  // Lazy-load performer list the first time the picker-mode modal opens
  useEffect(() => {
    if (!isOpen || opts.creator?.id || performers.length > 0) return;
    let cancelled = false;
    getFeaturedPerformers()
      .then((res) => {
        if (!cancelled) setPerformers(res.performers || []);
      })
      .catch(() => {
        // Non-fatal: SELECT_MODEL step renders an empty-state hint.
      });
    return () => { cancelled = true; };
  }, [isOpen, opts.creator?.id, performers.length]);

  const open = useCallback((o: BookCallOpenOptions = {}) => {
    setOpts(o);
    setIsOpen(true);
  }, []);

  const close = useCallback(() => setIsOpen(false), []);

  const activeCreator = opts.creator ?? EMPTY_CREATOR;

  return (
    <BookCallContext.Provider value={{ open, close, isOpen }}>
      {children}
      {isOpen && (
        <Suspense fallback={null}>
          <BookCallModal
            open={isOpen}
            onClose={close}
            creator={activeCreator}
            isOnline={true}
            initialDuration={opts.initialDuration}
            skipPackageStep={opts.skipPackageStep}
            performers={performers}
          />
        </Suspense>
      )}
    </BookCallContext.Provider>
  );
}

export function useBookCall(): BookCallContextValue {
  const ctx = useContext(BookCallContext);
  if (!ctx) {
    // Fallback: hard-navigate to the generic book page. Keeps components resilient
    // if a tree renders outside the provider during migration.
    return {
      isOpen: false,
      close: () => {},
      open: () => {
        window.location.href = "/book";
      },
    };
  }
  return ctx;
}
