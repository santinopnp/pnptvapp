import React, { useState, useEffect, useRef } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Link } from "react-router-dom";

const API_BASE = import.meta.env.VITE_API_URL || "https://pnptv.app";

export interface ManualWalletStrings {
  modalTitle: string;
  modalSubtitle: string;
  emailLabel: string;
  emailHint: string;
  emailPlaceholder: string;
  invalidEmail: string;
  errorGeneric: string;
  continueLabel: string;
  continuingLabel: string;
  instructionsTitle: string;
  instructionsNetwork: string;
  instructionsAddress: string;
  copy: string;
  copied: string;
  warning: string;
  confirming: string;
  confirmed: string;
  eta: string;
  qrHint: string;
  goHome: string;
}

export type ManualWalletMode =
  | { kind: "plan"; planId: string; priceUsd: number }
  | { kind: "donation"; amountUsd: number };

interface ManualWalletModalProps {
  s: ManualWalletStrings;
  mode: ManualWalletMode;
  onClose: () => void;
}

function Spinner({ size = 14 }: { size?: number }) {
  return (
    <svg
      className="animate-spin"
      style={{ width: size, height: size, display: "inline-block", verticalAlign: "middle" }}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
    </svg>
  );
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

export function ManualWalletModal({ s, mode, onClose }: ManualWalletModalProps) {
  const initialAmount = mode.kind === "plan" ? mode.priceUsd : mode.amountUsd;
  const [email, setEmail] = useState<string>("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [paymentId, setPaymentId] = useState<number | null>(null);
  const [recipientAddress, setRecipientAddress] = useState<string>("");
  const [amountUsd, setAmountUsd] = useState<number>(initialAmount);
  const [confirmed, setConfirmed] = useState(false);
  const pollTimer = useRef<number | null>(null);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [onClose]);

  const submit = async () => {
    setError(null);
    if (!isValidEmail(email)) { setError(s.invalidEmail); return; }
    setSubmitting(true);
    try {
      const url = mode.kind === "plan"
        ? `${API_BASE}/api/public/wallet-checkout/initiate`
        : `${API_BASE}/api/public/donate/wallet-initiate`;
      const body = mode.kind === "plan"
        ? { planId: mode.planId, email: email.trim().toLowerCase() }
        : { amountUsd: mode.amountUsd, email: email.trim().toLowerCase() };
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) { setError(s.errorGeneric); return; }
      setPaymentId(data.paymentId);
      setRecipientAddress(data.recipientAddress);
      setAmountUsd(Number(data.amountUsd));
    } catch {
      setError(s.errorGeneric);
    } finally {
      setSubmitting(false);
    }
  };

  useEffect(() => {
    if (!paymentId || confirmed) return;
    const tick = async () => {
      try {
        const r = await fetch(`${API_BASE}/api/public/wallet-checkout/status/${paymentId}`);
        const d = await r.json();
        if (d.ok && d.status === "confirmed") setConfirmed(true);
      } catch { /* retry next tick */ }
    };
    pollTimer.current = window.setInterval(tick, 15_000);
    tick();
    return () => { if (pollTimer.current) window.clearInterval(pollTimer.current); };
  }, [paymentId, confirmed]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(recipientAddress);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch { /* clipboard may be denied */ }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={onClose}
      style={{
        position: "fixed", inset: 0, background: "rgba(0,0,0,0.72)",
        backdropFilter: "blur(10px)", WebkitBackdropFilter: "blur(10px)",
        display: "flex", alignItems: "center", justifyContent: "center",
        zIndex: 1000, padding: "20px 16px",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "rgba(44,44,46,0.92)", border: "1px solid rgba(255,180,84,0.3)",
          borderRadius: 24, padding: "28px 24px",
          width: "100%", maxWidth: 420,
          boxShadow: "0 24px 48px rgba(0,0,0,0.6)",
          maxHeight: "90vh", overflowY: "auto",
        }}
      >
        <h2 style={{ margin: "0 0 8px", fontSize: 22, fontWeight: 800, color: "#ffffff" }}>
          {s.modalTitle}
        </h2>
        <p style={{ margin: "0 0 20px", fontSize: 13, lineHeight: 1.55, color: "#d6d6dc" }}>
          {s.modalSubtitle}
        </p>

        {!paymentId && (
          <div>
            <label style={{ display: "block", fontSize: 12, fontWeight: 600, color: "#d6d6dc", marginBottom: 6 }}>
              {s.emailLabel}
            </label>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder={s.emailPlaceholder}
              autoComplete="email"
              disabled={submitting}
              style={{
                width: "100%", padding: "12px 14px", borderRadius: 12,
                border: "1px solid rgba(255,255,255,0.15)", background: "rgba(0,0,0,0.3)",
                color: "#ffffff", fontSize: 14, outline: "none",
              }}
            />
            <p style={{ margin: "8px 0 16px", fontSize: 11, color: "#8e8e93" }}>
              {s.emailHint}
            </p>
            {error && (
              <p style={{ margin: "0 0 12px", fontSize: 12, color: "#fca5a5" }}>{error}</p>
            )}
            <button
              onClick={submit}
              disabled={submitting || !email}
              style={{
                width: "100%", padding: "14px 18px", borderRadius: 14, border: "none",
                background: submitting ? "rgba(255,255,255,0.08)" : "linear-gradient(90deg, #10b981, #059669)",
                color: "#ffffff", fontSize: 14, fontWeight: 800,
                cursor: submitting ? "not-allowed" : "pointer",
                textTransform: "uppercase", letterSpacing: "0.05em",
              }}
            >
              {submitting ? s.continuingLabel : s.continueLabel}
            </button>
          </div>
        )}

        {paymentId && !confirmed && (
          <div>
            <div style={{ textAlign: "center", marginBottom: 16 }}>
              <p style={{ margin: "0 0 4px", fontSize: 12, color: "#8e8e93", textTransform: "uppercase", letterSpacing: "0.08em" }}>
                {s.instructionsTitle}
              </p>
              <p style={{ margin: "0 0 2px", fontSize: 32, fontWeight: 800, color: "#ffffff" }}>
                ${amountUsd.toFixed(2)}
              </p>
              <p style={{ margin: 0, fontSize: 12, color: "#10b981", fontWeight: 600 }}>
                {s.instructionsNetwork}
              </p>
            </div>

            <div style={{ display: "flex", justifyContent: "center", marginBottom: 14, padding: 12, background: "#ffffff", borderRadius: 14 }}>
              <QRCodeSVG value={recipientAddress} size={160} level="M" />
            </div>
            <p style={{ margin: "0 0 10px", fontSize: 11, color: "#8e8e93", textAlign: "center" }}>
              {s.qrHint}
            </p>

            <p style={{ margin: "0 0 6px", fontSize: 11, color: "#8e8e93", textTransform: "uppercase", letterSpacing: "0.08em" }}>
              {s.instructionsAddress}
            </p>
            <div style={{
              padding: "10px 12px", borderRadius: 10, background: "rgba(0,0,0,0.4)",
              border: "1px solid rgba(255,255,255,0.1)", fontFamily: "monospace",
              fontSize: 12, color: "#ffffff", wordBreak: "break-all", marginBottom: 10,
            }}>
              {recipientAddress}
            </div>
            <button
              onClick={copy}
              style={{
                width: "100%", padding: "11px 14px", borderRadius: 10, border: "1px solid rgba(255,255,255,0.15)",
                background: "rgba(255,255,255,0.05)", color: "#ffffff", fontSize: 13, fontWeight: 600,
                cursor: "pointer", marginBottom: 14,
              }}
            >
              {copied ? s.copied : s.copy}
            </button>

            <p style={{ margin: "0 0 10px", fontSize: 11, color: "#fca5a5", lineHeight: 1.5 }}>
              {s.warning}
            </p>
            <p style={{ margin: 0, fontSize: 12, color: "#8e8e93", textAlign: "center" }}>
              <Spinner size={12} /> &nbsp;{s.confirming}
            </p>
            <p style={{ margin: "6px 0 0", fontSize: 11, color: "#8e8e93", textAlign: "center" }}>
              {s.eta}
            </p>
          </div>
        )}

        {confirmed && (
          <div style={{ textAlign: "center", padding: "12px 0" }}>
            <p style={{ margin: "0 0 10px", fontSize: 16, fontWeight: 800, color: "#10b981" }}>
              {s.confirmed}
            </p>
            <Link
              to="/"
              style={{
                display: "inline-block", padding: "12px 24px", borderRadius: 12,
                background: "linear-gradient(90deg, #10b981, #059669)", color: "#ffffff",
                fontSize: 14, fontWeight: 700, textDecoration: "none",
              }}
            >
              {s.goHome}
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}

// Detects X/Twitter, Instagram, Facebook, TikTok, Snapchat in-app browsers —
// these trap Meld/Privy iframes and silently break the on-ramp.
export function isInAppBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /Twitter for iPhone|Twitter for Android|FBAN|FBAV|Instagram|TikTok|Snapchat|Line\/|MicroMessenger/i.test(ua);
}
