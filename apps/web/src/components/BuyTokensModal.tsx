import { useEffect } from "react";

interface BuyTokensModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: (newBalance: number) => void;
  dpnsHandle?: string | null;
  initialAmountUsd?: number;
  initialPackageId?: string;
}

// Ru$h tokens are purchasable only through the main checkout (/checkout?type=tokens).
// This shim redirects there when opened; all existing call sites stay unchanged.
export function BuyTokensModal({ isOpen, initialPackageId }: BuyTokensModalProps) {
  useEffect(() => {
    if (!isOpen) return;
    const qs = initialPackageId ? `&pkg=${encodeURIComponent(initialPackageId)}` : "";
    const returnPath = encodeURIComponent(window.location.pathname + window.location.search);
    window.location.href = `/checkout?type=tokens${qs}&return=${returnPath}`;
  }, [isOpen, initialPackageId]);

  return null;
}
