import { useEffect, useRef } from "react";
import { useBuyRush } from "@/context/BuyRushContext";

interface BuyTokensModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: (newBalance: number) => void;
  dpnsHandle?: string | null;
  initialAmountUsd?: number;
  initialPackageId?: string;
}

/**
 * Backwards-compatible shim that defers to the app-wide BuyRushModal (owned by
 * BuyRushProvider in App.tsx). Old call sites pass isOpen/onClose and keep
 * working — this just hands off to the shared modal and syncs close back.
 */
export function BuyTokensModal({
  isOpen,
  onClose,
  initialAmountUsd,
  initialPackageId,
}: BuyTokensModalProps) {
  const { open, close, isOpen: modalOpen } = useBuyRush();
  const prevOpen = useRef(false);

  // Open when parent flips isOpen=true.
  useEffect(() => {
    if (isOpen && !prevOpen.current) {
      open({ suggestedUsd: initialAmountUsd, initialPackageId });
    }
    prevOpen.current = isOpen;
  }, [isOpen, initialAmountUsd, initialPackageId, open]);

  // When the shared modal closes externally, bubble up to parent.
  useEffect(() => {
    if (!modalOpen && prevOpen.current && isOpen) {
      onClose();
      prevOpen.current = false;
    }
  }, [modalOpen, isOpen, onClose]);

  // When the parent flips isOpen=false, mirror by closing the shared modal.
  useEffect(() => {
    if (!isOpen && modalOpen) close();
  }, [isOpen, modalOpen, close]);

  return null;
}
