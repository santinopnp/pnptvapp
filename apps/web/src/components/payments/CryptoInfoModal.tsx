import { useState } from "react";
import { Shield, X as XIcon, Copy, CheckCircle } from "lucide-react";
import { copyToClipboard } from "@/lib/browserEnv";

export function hasSeenCryptoModal(): boolean {
  try { return sessionStorage.getItem("pnptv_crypto_seen") === "1"; } catch { return false; }
}

export function markCryptoModalSeen(): void {
  try { sessionStorage.setItem("pnptv_crypto_seen", "1"); } catch {}
}

export function CryptoInfoModal({ userEmail, onConfirm, onClose }: {
  userEmail: string | null;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    if (!userEmail) return;
    copyToClipboard(userEmail).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }).catch(() => {});
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4"
      style={{ background: "rgba(0,0,0,0.72)" }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="crypto-modal-title"
    >
      <div
        className="w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl overflow-hidden flex flex-col"
        style={{ background: "#141414", border: "1px solid rgba(255,255,255,0.08)", maxHeight: "92dvh" }}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 pt-5 pb-3 flex-shrink-0">
          <div className="flex items-center gap-2.5">
            <div
              className="w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0"
              style={{ background: "rgba(212,0,122,0.12)", border: "1px solid rgba(212,0,122,0.25)" }}
            >
              <Shield className="w-4.5 h-4.5" style={{ color: "#D4007A" }} aria-hidden="true" />
            </div>
            <h2 id="crypto-modal-title" className="text-base font-bold text-pnp-textPrimary leading-tight">
              Before we open checkout
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="w-8 h-8 flex items-center justify-center rounded-lg text-pnp-textSecondary hover:text-pnp-textPrimary transition-colors"
          >
            <XIcon className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Body — scrollable */}
        <div className="overflow-y-auto px-5 pb-2 space-y-4 text-sm text-pnp-textSecondary flex-1">
          <p className="text-pnp-textPrimary text-[15px] leading-relaxed">
            PNPtv! is a California-based platform. We process memberships through a licensed crypto payment partner — which means your PNPtv! identity stays completely separate from your transaction.
          </p>

          {/* How it works */}
          <div className="space-y-3">
            <p className="text-xs font-semibold uppercase tracking-wider text-pnp-textTertiary">How it works</p>
            <div className="flex gap-3">
              <span
                className="w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold flex-shrink-0 mt-0.5"
                style={{ background: "rgba(212,0,122,0.15)", color: "#D4007A" }}
              >1</span>
              <p className="leading-relaxed">You'll receive a <span className="text-pnp-textPrimary font-medium">crypto invoice</span> for the exact amount — simple and secure.</p>
            </div>
            <div className="flex gap-3">
              <span
                className="w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold flex-shrink-0 mt-0.5"
                style={{ background: "rgba(212,0,122,0.15)", color: "#D4007A" }}
              >2</span>
              <p className="leading-relaxed">Our system creates a <span className="text-pnp-textPrimary font-medium">temporary wallet linked to your account</span> — your fee routes from there to PNPtv!, keeping everything clean and private.</p>
            </div>
          </div>

          {/* Email confirmation */}
          {userEmail && (
            <div
              className="rounded-xl p-3.5 space-y-2"
              style={{ background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.08)" }}
            >
              <p className="text-xs font-semibold uppercase tracking-wider text-pnp-textTertiary">Your account email</p>
              <p className="text-xs leading-relaxed">Use this email during checkout so we can match your payment to your account.</p>
              <button
                type="button"
                onClick={handleCopy}
                className="w-full flex items-center justify-between gap-2 rounded-lg px-3 py-2.5 transition-colors"
                style={{ background: "rgba(212,0,122,0.08)", border: "1px solid rgba(212,0,122,0.20)" }}
                aria-label={copied ? "Copied!" : "Tap to copy email"}
              >
                <span className="font-medium text-white text-sm truncate">{userEmail}</span>
                <span className="flex items-center gap-1.5 text-xs flex-shrink-0" style={{ color: copied ? "#30D158" : "#D4007A" }}>
                  {copied ? <CheckCircle className="w-3.5 h-3.5" aria-hidden="true" /> : <Copy className="w-3.5 h-3.5" aria-hidden="true" />}
                  {copied ? "Copied" : "Copy"}
                </span>
              </button>
            </div>
          )}

          {/* Privacy */}
          <div
            className="rounded-xl p-3.5 space-y-1.5"
            style={{ background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.06)" }}
          >
            <p className="text-xs font-semibold uppercase tracking-wider text-pnp-textTertiary">Your privacy</p>
            <p className="leading-relaxed">Our payment partner only knows you bought crypto — not what it's for. Your PNPtv! activity, your public life, your private life — all separate environments, all yours. PNPtv! never stores any payment identity data.</p>
            <p className="leading-relaxed mt-1">Depending on your location, the payment vendor may ask to verify your identity per local crypto regulations. That information stays between you and them.</p>
          </div>

          {/* Refunds */}
          <p className="leading-relaxed pb-1">
            Our full satisfaction and refund policies apply.{" "}
            <a href="/terms" target="_blank" rel="noopener noreferrer" className="underline text-pnp-textPrimary hover:opacity-80">Terms & Conditions</a>
            {" "}or{" "}
            <a href="mailto:support@pnptv.app" className="underline text-pnp-textPrimary hover:opacity-80">contact support</a>
            {" "}if you have questions.
          </p>
        </div>

        {/* Footer CTA */}
        <div className="px-5 py-4 flex-shrink-0" style={{ borderTop: "1px solid rgba(255,255,255,0.07)" }}>
          <button
            type="button"
            onClick={onConfirm}
            className="w-full h-12 rounded-xl font-bold text-sm text-white flex items-center justify-center gap-2 transition-all duration-150 active:scale-[0.98]"
            style={{ background: "#D4007A" }}
          >
            Got it, let's go →
          </button>
        </div>
      </div>
    </div>
  );
}
